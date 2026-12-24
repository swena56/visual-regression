// Repeating what failed in a run, and stopping runs that a newer commit has made pointless: real scripts, browser and database.
import { execFile } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { claimItem, finalizeRunIfDone } from '../src/server/jobs/worker.js';
import { commitState } from '../src/server/services/commitStatus.js';
import { insights } from '../src/server/services/insights.js';
import { promoteCaptures } from '../src/server/services/references.js';
import { runOutcomes, runVerdict } from '../src/server/services/verdict.js';
import { startLive, type Live } from './helpers/live.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';
import { createRun } from '../src/server/services/runs.js';
import { withDefaults } from '../src/server/routes/schemas.js';

let live: Live;
let url: string;
/** What the site does wrong at the moment. */
let broken = false, restless = false, changed = false;
/** How many requests for the shop page fail before it works. */
let failures = 0;
const code = (key: string, address: string) => `import { defineScenario } from '@visual-regression/sdk';\nexport default defineScenario({ name: 'x', run: async ({ page, capture, baseUrl }) => {
  await page.goto(baseUrl + '${address}'); await capture('${key}-early'); if (!(await page.$('#ok'))) throw new Error('the page is broken'); await capture('${key}'); } });\n`;

beforeAll(async () => {
  live = await startLive({
    site: (req, res) => {
      res.setHeader('content-type', 'text/html');
      const bad = req.url === '/shop' && (broken || failures-- > 0);
      const ticking = req.url === '/shop' && restless ? `<p>All <span class="clock">0</span></p><script>setInterval(() => { document.querySelector('.clock').textContent = performance.now(); }, 5)</script>` : '';
      res.end(`<body style="margin:0"><h1>Page</h1>${bad ? '' : '<p id="ok">ok</p>'}${ticking}<div style="width:40px;height:30px;background:${changed && req.url === '/blog' ? '#c00' : '#00c'}"></div></body>`);
    },
    scripts: { shop: code('shop', '/shop'), blog: code('blog', '/blog') },
  });
  url = await live.app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(async () => { await live?.stop(); });

const call = async (method: string, address: string, payload?: unknown) => {
  const r = await live.app.inject({ method: method as 'POST', url: address, ...(payload === undefined ? {} : { payload: payload as object }) });
  return { status: r.statusCode, body: r.json() };
};
const over = async (id: string) => {
  const end = Date.now() + 60_000;
  while (!['completed', 'cancelled'].includes((await live.db.query('SELECT status FROM runs WHERE id = $1', [id])).rows[0].status)) {
    if (Date.now() > end) throw new Error('the run did not finish');
    await new Promise((r) => setTimeout(r, 50));
  }
};
const start = async () => {
  const { status, body } = await call('POST', `/api/projects/${live.projectId}/runs`, { environment: 'test' });
  expect(status, JSON.stringify(body)).toBeLessThan(300);
  await over(body.id);
  return body.id as string;
};
const approveAll = async (id: string, scenario?: string) => {
  const caps = (await live.db.query(`SELECT c.id, c.reference_revision FROM captures c JOIN capture_definitions d ON d.id = c.capture_definition_id
      WHERE c.run_id = $1 AND c.status IN ('missing_reference', 'visual_change') AND NOT c.superseded AND ($2::uuid IS NULL OR d.scenario_id = $2)`, [id, scenario ?? null])).rows;
  await promoteCaptures(live.db, { items: caps.map((c) => ({ captureId: c.id, expectedRevision: c.reference_revision })), reviewer: 'r', comment: '' });
};
/** Every place that says how a run did. */
const everywhere = async (id: string) => ({
  verdict: await runVerdict(live.db, id),
  outcome: (await runOutcomes(live.db, [id])).get(id),
  commit: await commitState(live.db, id),
  detail: (await call('GET', `/api/runs/${id}`)).body,
  listed: (await call('GET', '/api/runs')).body.find((r: any) => r.id === id),
  captures: (await call('GET', `/api/captures?runId=${id}`)).body,
  dashboard: (await call('GET', '/api/dashboard')).body.projects[0],
});

describe('retry', () => {
  it('repeats only what failed; the earlier result stays but counts nowhere', async () => {
    await approveAll(await start());
    broken = true;
    const id = await start();
    const before = await everywhere(id);
    expect(before.verdict).toMatchObject({ verdict: 'fail', failedItems: [{ scenario: 'shop' }] });
    expect(before.outcome).toMatchObject({ outcome: 'failed', failed: 1 });

    broken = false;
    await live.db.query(`UPDATE runs SET notify_checked = true, commit_sha = 'abc1234', status_reported = 'failure' WHERE id = $1`, [id]);
    expect(await call('POST', `/api/runs/${id}/retry`)).toEqual({ status: 200, body: { items: 1 } });
    const reopened = (await live.db.query('SELECT status, finished_at, notify_checked, status_due FROM runs WHERE id = $1', [id])).rows[0];
    expect(reopened).toMatchObject({ finished_at: null, notify_checked: false, status_due: true });
    expect((await call('POST', `/api/runs/${id}/retry`)).body.message).toContain('has not finished');
    await over(id);

    const after = await everywhere(id);
    expect(after.verdict).toMatchObject({
      verdict: 'pass', reasons: [], failedItems: [], itemCounts: { done: 2 }, captureCounts: { passed: 4 }, missingReferences: [],
      passedOnRetry: [{ scenario: 'shop', viewport: 'small', retry: 1 }],
    });
    expect(after.outcome).toMatchObject({ outcome: 'passed', failed: 0, toReview: 0, missing: 0 });
    expect(after.commit).toEqual({ state: 'success', description: '4 capture(s), no changes, 1 passed on retry' });
    expect(after.listed).toMatchObject({ item_total: 2, item_finished: 2 });
    expect(after.detail.captureCounts).toEqual({ passed: 4 });
    expect(after.captures.total).toBe(4);
    expect(after.detail.items.map((i: any) => [i.scenario_name, i.status, i.retry, i.superseded]))
      .toEqual([['blog', 'done', 0, false], ['shop', 'done', 1, false], ['shop', 'script_failure', 0, true]]);
    // Still there to look at.
    expect((await call('GET', `/api/captures?runId=${id}&superseded=true`)).body.items).toMatchObject([{ key: 'shop-early', superseded: true }]);
    expect((await call('POST', `/api/runs/${id}/retry`)).body.message).toBe('nothing in this run failed or was unstable');
  });

  it('repeats what never settled, and refuses to approve what it replaced', async () => {
    restless = true;
    const id = await start();
    expect((await runVerdict(live.db, id))!.captureCounts).toEqual({ passed: 2, unstable: 2 });
    restless = false;
    // Changes the page for good, so there is something to approve in both.
    const early = (await live.db.query(`SELECT id, reference_revision FROM captures WHERE run_id = $1 AND status = 'unstable' LIMIT 1`, [id])).rows[0];
    await call('POST', `/api/runs/${id}/retry`);
    await over(id);
    const after = await everywhere(id);
    expect(after.verdict).toMatchObject({ verdict: 'pass', captureCounts: { passed: 4 }, passedOnRetry: [{ scenario: 'shop' }] });
    expect(after.dashboard.pending_review).toBe(0);
    await live.db.query(`UPDATE captures SET status = 'visual_change' WHERE id = $1`, [early.id]);
    expect((await call('POST', '/api/promotions/preview', { captureIds: [early.id] })).body).toMatchObject({ eligibleCount: 0 });
    expect((await call('POST', '/api/promotions', { items: [{ captureId: early.id, expectedRevision: early.reference_revision }] })).body.details ?? [])
      .toEqual(expect.arrayContaining([expect.objectContaining({ reason: 'replaced by a retry' })]));
    expect((await call('POST', '/api/captures/review', { captureIds: [early.id], decision: 'approved' })).body.updated).toBe(0);
    expect((await runVerdict(live.db, id))!.verdict).toBe('pass');
    await live.db.query(`UPDATE captures SET status = 'unstable' WHERE id = $1`, [early.id]);
    // The first try still tells that the checkpoint is unreliable, but the week counts each capture once.
    const seen = await insights(live.db, live.projectId, 30);
    expect(seen.flaky.find((f) => f.key === 'shop')?.unstable).toBe(1);
    expect(seen.weeks[0].unstable).toBe(0);
  });

  it('never repeats a plain change, and keeps an approval made before the retry', async () => {
    changed = true;
    const only = await start();
    expect((await call('POST', `/api/runs/${only}/retry`)).body.message).toBe('nothing in this run failed or was unstable');
    broken = true;
    const id = await start();
    // Not the broken page: it would become the reference that the repaired one is compared with.
    await approveAll(id, live.scenarios.blog);
    broken = false;
    await call('POST', `/api/runs/${id}/retry`);
    await over(id);
    expect((await runOutcomes(live.db, [id])).get(id)).toMatchObject({ outcome: 'passed', failed: 0 });
    expect((await commitState(live.db, id))!.state).toBe('success');
  });

  it('stops after five times, and can be cancelled', async () => {
    broken = true;
    const id = await start();
    await call('POST', `/api/runs/${id}/retry`);
    await call('POST', `/api/runs/${id}/cancel`, {});
    await over(id);
    expect((await runVerdict(live.db, id))!.verdict).not.toBe('pass');
    const other = await start();
    await live.db.query('UPDATE run_items SET retry = 5 WHERE run_id = $1', [other]);
    expect((await call('POST', `/api/runs/${other}/retry`)).body.message).toContain('repeated 5 times already');
    broken = false;
  });

  it('is done by the CI script, which then exits as the server decides', async () => {
    const ci = (...more: string[]) => new Promise<{ code: number; out: string }>((resolve) => {
      execFile(process.execPath, ['scripts/vr-ci.mjs', '--url', url, '--project', 'Live', '--env', 'test', '--timeout', '60', ...more], { env: { ...process.env, VR_TOKEN: '' } },
        (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
    });
    expect(await ci('--retry-failed', 'often')).toMatchObject({ code: 2, out: expect.stringContaining('needs a whole number') });
    failures = 1;
    const passed = await ci('--retry-failed', '2');
    expect(passed.code, passed.out).toBe(0);
    expect(passed.out).toContain('repeating 1 scenario run(s)');
    expect(passed.out).toContain('passed on retry 1: shop [small]');
    failures = 1;
    const failed = await ci();
    expect(failed.code, failed.out).toBe(1);
    failures = 0;
  });
});

describe('replacing outdated runs', () => {
  let t: TestDatabase;
  let projectId: string, scenario: string;
  const settings = (more: object = {}) => withDefaults({ environments: { test: { baseUrl: 'http://x.test' }, other: { baseUrl: 'http://y.test' } }, ...more });
  const run = async (commit: string | undefined, branch: string | undefined, more: object = {}, s = settings()) => (await createRun(t.db, {
    projectId, settings: s, environment: 'test', priority: 0, requestedBy: 'ci', browserKey: 'b', git: { repository: 'a/b', commit, branch }, ...more,
  })).id;
  const state = async (id: string) => (await t.db.query('SELECT status, cancel_requested, replaced_by FROM runs WHERE id = $1', [id])).rows[0];
  beforeAll(async () => {
    t = await startTestDatabase();
    projectId = (await t.db.query(`INSERT INTO projects (name, settings) VALUES ('P', '{}') RETURNING id`)).rows[0].id;
    scenario = (await t.db.query(`INSERT INTO scenarios (project_id, name, script_path, viewports, tags) VALUES ($1, 's', 's.mjs', '{desktop,mobile}', '{smoke}') RETURNING id`, [projectId])).rows[0].id;
  });
  afterAll(async () => { await t?.stop(); });

  it('stops an unfinished run of the same branch and selection, and never calls it a pass', async () => {
    const old = await run('1111111', 'feature');
    const item = await claimItem(t.db, 'w');
    expect(item!.run_id).toBe(old);
    const next = await run('2222222', 'feature');
    // One item is being worked on: its worker sees the request, and the run closes when it lets go.
    expect(await state(old)).toMatchObject({ status: 'running', cancel_requested: true, replaced_by: next });
    await t.db.query(`UPDATE run_items SET status = 'cancelled' WHERE id = $1`, [item!.id]);
    await finalizeRunIfDone(t.db, old);
    expect(await runVerdict(t.db, old)).toMatchObject({ verdict: 'incomplete', reasons: ['replaced by a run for a newer commit'] });
    expect(await commitState(t.db, old)).toEqual({ state: 'error', description: 'No result: replaced by a run for a newer commit' });
    expect((await runOutcomes(t.db, [old])).get(old)!.outcome).toBe('cancelled');
    expect(await state(next)).toMatchObject({ status: 'queued', cancel_requested: false, replaced_by: null });
  });

  it('leaves every other run alone', async () => {
    const keep = async (first: Promise<string>, second: () => Promise<string>) => { const id = await first; await second(); expect(await state(id)).toMatchObject({ status: 'queued', replaced_by: null }); };
    await keep(run('1', 'main'), () => run('2', 'main'));
    await keep(run('1', 'same'), () => run('1', 'same'));
    await keep(run('1', 'a'), () => run('2', 'b'));
    await keep(run('1', 'tags', { tags: ['smoke'] }), () => run('2', 'tags'));
    await keep(run('1', 'sizes', { viewports: ['mobile'] }), () => run('2', 'sizes', { viewports: ['desktop'] }));
    await keep(run('1', 'one', { scenarioIds: [scenario] }), () => run('2', 'one'));
    await keep(run('1', 'env'), () => run('2', 'env', { environment: 'other' }));
    await keep(run('1', 'off'), () => run('2', 'off', {}, settings({ replaceOutdatedRuns: false })));
    await keep(run(undefined, 'none'), () => run('2', 'none'));
    await keep(run('1', 'plain'), () => run(undefined, 'plain'));
  });
});
