// Limits per checkpoint, setting a checkpoint aside, and masking what keeps a page from settling: real scripts, browser and database.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commitState } from '../src/server/services/commitStatus.js';
import { insights } from '../src/server/services/insights.js';
import { promoteCaptures } from '../src/server/services/references.js';
import { runOutcomes, runVerdict } from '../src/server/services/verdict.js';
import { compileSteps, readScript } from '../src/server/scripts/builder.js';
import { requirementFor } from '../src/server/security/auth.js';
import { ScenarioStepsSchema } from '../src/shared/steps.js';
import { startLive, type Live } from './helpers/live.js';

process.env.SECRET_KEY ??= 'noise-test-secret-key';
let live: Live;
let changed = false;
const steps = (list: unknown[]) => compileSteps(ScenarioStepsSchema.parse({ name: 'x', viewports: ['small'], steps: list }), '@visual-regression/sdk');
const code = (body: string) => `import { defineScenario } from '@visual-regression/sdk';\nexport default defineScenario({ name: 'x', run: async ({ page, capture, baseUrl }) => {\n${body}\n} });\n`;
const CLOCK = `<body style="margin:0"><h1>Status</h1><p>All <span class="clock" style="display:inline-block;width:12em;overflow:hidden">0</span></p><script>setInterval(() => { document.querySelector('.clock').textContent = performance.now(); }, 5)</script>`;

beforeAll(async () => {
  live = await startLive({
    site: (req, res) => {
      res.setHeader('content-type', 'text/html');
      // 400×300: the bar is 40×30 px, exactly 1% of the image.
      res.end(req.url === '/clock' ? CLOCK : `<body style="margin:0"><div id="bar" style="width:40px;height:30px;background:${changed ? '#c00' : '#00c'}"></div></body>`);
    },
    scripts: {
      two: steps([{ type: 'navigate', url: '/' }, { type: 'capture', key: 'loose' }, { type: 'capture', key: 'strict' }]),
      one: steps([{ type: 'navigate', url: '/' }, { type: 'capture', key: 'only' }]),
      clock: steps([{ type: 'navigate', url: '/clock' }, { type: 'capture', key: 'status' }]),
      grouped: steps([{ type: 'navigate', url: '/clock' }, { type: 'capture', key: 'status' }]),
      written: code(`await page.goto(baseUrl + '/clock'); await capture('status');`),
    },
  });
});
afterAll(async () => { await live?.stop(); });

const call = async (method: string, url: string, payload?: unknown) => {
  const r = await live.app.inject({ method: method as 'POST', url, ...(payload === undefined ? {} : { payload: payload as object }) });
  return { status: r.statusCode, body: r.json() };
};
const byKey = async (name: string) => {
  const r = await live.run(name);
  const keys = new Map((await live.db.query('SELECT id, key FROM capture_definitions')).rows.map((d) => [d.id, d.key]));
  return { id: r.id, item: r.item, of: Object.fromEntries(r.captures.map((c) => [keys.get(c.capture_definition_id), c])) as Record<string, any> };
};
const approve = async (name: string) => {
  const r = await byKey(name);
  await promoteCaptures(live.db, { items: Object.values(r.of).map((c) => ({ captureId: c.id, expectedRevision: 0 })), reviewer: 'r', comment: '' });
  return r;
};
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const script = (name: string) => readFile(path.join(live.config.scriptsDir, `${name}.mjs`), 'utf8');

describe('limits of one checkpoint', () => {
  it('apply to that checkpoint alone, are stored with each result, and can be taken away again', async () => {
    changed = false;
    const first = await approve('two');
    const limits = (body: object) => call('PUT', `/api/captures/${first.of.loose.id}/limits`, body);
    expect(await limits({ maxMismatchPct: 2, colorThreshold: null })).toMatchObject({ status: 400, body: { message: expect.stringContaining('say why') } });
    expect((await limits({ maxMismatchPct: 101, colorThreshold: null, reason: 'x' })).status).toBe(400);
    expect((await limits({ maxMismatchPct: 2, colorThreshold: null, reason: 'noisy bar' })).body)
      .toMatchObject({ limits: { maxMismatchPct: 2, colorThreshold: null, reason: 'noisy bar' }, project: { maxMismatchPct: 0, colorThreshold: 0.1 } });

    changed = true;
    const second = await byKey('two');
    expect(second.of.loose).toMatchObject({ status: 'passed', mismatch_pixels: 1200, comparison: { maxMismatchPct: 2, colorThreshold: 0.1, limits: { reason: 'noisy bar' } } });
    expect(second.of.strict).toMatchObject({ status: 'visual_change', mismatch_pixels: 1200, comparison: { maxMismatchPct: 0 } });
    expect(second.of.strict.comparison.limits).toBeUndefined();

    // A tolerance of 1 accepts any colour: the value the image is compared with, not only the one it is judged by.
    await limits({ maxMismatchPct: null, colorThreshold: 1, reason: 'any colour' });
    expect((await byKey('two')).of).toMatchObject({ loose: { status: 'passed', mismatch_pixels: 0 }, strict: { status: 'visual_change' } });
    expect((await limits({ maxMismatchPct: null, colorThreshold: null })).body.limits).toBeNull();
    expect((await byKey('two')).of.loose.status).toBe('visual_change');
    expect((await live.db.query(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'checkpoint.limits'`)).rows[0].n).toBe(3);
  });
});

describe('setting a checkpoint aside', () => {
  it('keeps it in sight without letting it fail the run, until the day has passed', async () => {
    const [{ id }] = (await live.db.query(`SELECT c.id FROM captures c JOIN capture_definitions d ON d.id = c.capture_definition_id WHERE d.key = 'strict' LIMIT 1`)).rows;
    const aside = (until: string, reason = 'being fixed') => call('PUT', `/api/captures/${id}/aside`, { until, reason });
    for (const [until, reason] of [[inDays(-1), 'x'], [inDays(91), 'x'], [inDays(1), ''], ['soon', 'x']]) expect((await aside(until, reason)).status).toBe(400);
    const before = await byKey('two');
    expect((await aside(inDays(5))).body.aside).toMatchObject({ until: inDays(5), reason: 'being fixed' });

    changed = false;
    await live.db.query(`UPDATE capture_definitions SET max_mismatch_pct = NULL`);
    changed = true;
    await call('PUT', `/api/captures/${before.of.loose.id}/limits`, { maxMismatchPct: 5, colorThreshold: null, reason: 'passes' });
    const run = await byKey('two');
    expect(run.of.strict).toMatchObject({ status: 'visual_change', aside: { reason: 'being fixed', until: inDays(5) } });
    const v = (await runVerdict(live.db, run.id))!;
    expect(v).toMatchObject({ verdict: 'pass', reasons: [], changes: [], captureCounts: { passed: 1, visual_change: 1 } });
    expect(v.setAside).toMatchObject([{ key: 'strict', status: 'visual_change', reason: 'being fixed', until: inDays(5) }]);
    expect((await runOutcomes(live.db, [run.id])).get(run.id)).toMatchObject({ outcome: 'passed', toReview: 0, setAside: 1 });
    expect(await commitState(live.db, run.id)).toEqual({ state: 'success', description: '2 capture(s), no changes, 1 set aside' });
    expect((await call('GET', `/api/captures?runId=${run.id}&aside=true`)).body.items).toMatchObject([{ key: 'strict' }]);
    expect((await call('GET', `/api/captures?runId=${run.id}&reviewStatus=pending&aside=false&status=visual_change`)).body.total).toBe(0);
    expect((await call('GET', '/api/dashboard')).body.projects[0].pending_review).toBe(0);
    expect((await insights(live.db, live.projectId, 30)).setAside).toMatchObject([{ key: 'strict', until: inDays(5) }]);
    // The run before it was set aside keeps its result.
    expect((await runVerdict(live.db, before.id))!.verdict).toBe('fail');

    await live.db.query(`UPDATE capture_definitions SET aside_until = (now() AT TIME ZONE 'UTC')::date - 1 WHERE aside_until IS NOT NULL`);
    const after = await byKey('two');
    expect(after.of.strict.aside).toBeNull();
    expect((await runVerdict(live.db, after.id))!.verdict).toBe('fail');
    expect((await runVerdict(live.db, run.id))!.verdict).toBe('pass');
    expect((await insights(live.db, live.projectId, 30)).setAside).toEqual([]);
  });

  it('never makes a run pass that checked nothing else', async () => {
    changed = false;
    const first = await approve('one');
    await call('PUT', `/api/captures/${first.of.only.id}/aside`, { until: inDays(0), reason: 'today only' });
    const run = await byKey('one');
    expect(run.of.only).toMatchObject({ status: 'passed', aside: { until: inDays(0) } });
    expect(await runVerdict(live.db, run.id)).toMatchObject({ verdict: 'incomplete', reasons: ['every page it captured is set aside'] });
    expect((await runOutcomes(live.db, [run.id])).get(run.id)!.outcome).toBe('incomplete');
    expect((await commitState(live.db, run.id))!.state).toBe('error');
    expect((await call('DELETE', `/api/captures/${first.of.only.id}/aside`)).body.aside).toBeNull();
    expect((await runVerdict(live.db, (await byKey('one')).id))!.verdict).toBe('pass');
  });
});

describe('masking what keeps a page from settling', () => {
  it('adds the selector to the capture step as a new revision, and the page settles', async () => {
    const c = (await byKey('clock')).of.status;
    expect(c.status).toBe('unstable');
    const mask = (selector: string) => call('POST', `/api/captures/${c.id}/mask`, { selector });
    expect((await mask('body')).body.message).toContain('only an element that kept this page from settling');
    // Two people at once: one adds it, the other is told so, and nothing is lost.
    const both = await Promise.all([mask('span.clock'), mask('span.clock')]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    const saved = readScript(await script('clock'));
    expect(saved.mode === 'visual' && saved.spec.steps[1]).toMatchObject({ key: 'status', mask: ['span.clock'] });
    expect((await live.db.query('SELECT mode, comment FROM script_revisions WHERE scenario_id = $1', [live.scenarios.clock])).rows).toEqual([{ mode: 'visual', comment: 'masked span.clock in "status"' }]);
    expect((await byKey('clock')).of.status.status).toBe('missing_reference');
  });

  it('says what to write where it cannot change the script', async () => {
    const before = await script('written');
    const c = (await byKey('written')).of.status;
    expect((await call('POST', `/api/captures/${c.id}/mask`, { selector: 'span.clock' })).body)
      .toEqual({ added: false, where: 'the script written.mjs, where it captures "status"', line: 'await capture("status", { mask: ["span.clock"] });' });
    expect(await script('written')).toBe(before);

    const g = (await byKey('grouped')).of.status;
    await call('POST', `/api/projects/${live.projectId}/step-groups`, { name: 'look', steps: [{ type: 'capture', key: 'status' }] });
    await call('PUT', `/api/scenarios/${live.scenarios.grouped}/steps`, { spec: { name: 'grouped', viewports: ['small'], steps: [{ type: 'navigate', url: '/clock' }, { type: 'useGroup', group: 'look' }] } });
    expect((await call('POST', `/api/captures/${g.id}/mask`, { selector: 'span.clock' })).body).toMatchObject({ added: false, where: expect.stringContaining('step group "look"'), line: 'span.clock' });
  });
});

describe('what comes with it', () => {
  it('names the element behind a change that came and went', async () => {
    await live.db.query('UPDATE capture_definitions SET aside_until = NULL, max_mismatch_pct = NULL, limits_reason = NULL');
    for (const now of [false, true, false]) { changed = now; await byKey('one'); }
    const f = (await insights(live.db, live.projectId, 30)).flaky.find((x) => x.key === 'only');
    expect(f).toMatchObject({ cameAndWent: 1, differed: ['div#bar'] });
  });

  it('exports limits, and asks for the right role', async () => {
    const [{ id }] = (await live.db.query(`SELECT c.id FROM captures c JOIN capture_definitions d ON d.id = c.capture_definition_id WHERE d.key = 'loose' LIMIT 1`)).rows;
    await call('PUT', `/api/captures/${id}/limits`, { maxMismatchPct: 0.5, colorThreshold: 0.2, reason: 'chart' });
    const bundle = (await call('GET', `/api/projects/${live.projectId}/export`)).body;
    bundle.project.name = 'Copy';
    for (const s of bundle.scenarios) s.scriptPath = `copy/${s.scriptPath}`;
    const { body } = await call('POST', '/api/projects/import', bundle);
    expect((await live.db.query(`SELECT d.key, d.max_mismatch_pct, d.color_threshold, d.limits_reason FROM capture_definitions d JOIN scenarios s ON s.id = d.scenario_id WHERE s.project_id = $1 AND d.max_mismatch_pct IS NOT NULL`, [body.id])).rows)
      .toEqual([{ key: 'loose', max_mismatch_pct: 0.5, color_threshold: 0.2, limits_reason: 'chart' }]);
    expect([['PUT', 'limits'], ['PUT', 'aside'], ['DELETE', 'aside'], ['POST', 'mask'], ['GET', 'checkpoint']].map(([m, x]) => requirementFor(m, `/api/captures/1/${x}`)))
      .toEqual(['reviewer', 'reviewer', 'reviewer', 'editor', 'viewer']);
  });
});
