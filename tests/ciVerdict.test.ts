import { execFile } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { config as baseConfig } from '../src/server/config.js';
import { generateToken, hashToken, requirementFor } from '../src/server/security/auth.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

let t: TestDatabase;
let app: FastifyInstance;
let url: string;

beforeAll(async () => {
  t = await startTestDatabase();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-verdict-'));
  const scriptsDir = path.join(dataDir, 'scripts');
  await mkdir(scriptsDir, { recursive: true });
  const store = new ArtifactStore(dataDir);
  await store.init();
  const config = { ...baseConfig, dataDir, scriptsDir, staticDir: path.join(dataDir, 'no-client'), oidc: null };
  app = await buildApp({ db: t.db, store, config, recorder: new RecorderManager(1) });
  url = await app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(async () => {
  await app?.close();
  await t?.stop();
});

interface Outcome {
  /** Captures to record, in creation order. */
  captures: { status: string; count: number }[];
  itemStatus?: string;
  runStatus?: string;
  /** Key of an approved desktop reference that existed before the run and is not among the captures. */
  approved?: string;
}

/** Runs the real CI script against the real API; this function plays the worker and records the given outcome. */
async function ci(name: string, outcome: Outcome): Promise<{ code: number; out: string; runId: string }> {
  const settings = { environments: { test: { baseUrl: 'http://app.test' } } };
  const projectId = (await t.db.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id', [name, settings])).rows[0].id;
  const scenarioId = (await t.db.query(
    'INSERT INTO scenarios (project_id, name, script_path) VALUES ($1, $2, $3) RETURNING id', [projectId, 'Shop', `${name}.mjs`])).rows[0].id;

  if (outcome.approved) {
    await t.db.query(
      `WITH a AS (INSERT INTO artifacts (sha256, size_bytes, mime) VALUES ($3, 1, 'image/png') ON CONFLICT (sha256) DO UPDATE SET size_bytes = 1 RETURNING sha256),
            d AS (INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, $2) RETURNING id),
            h AS (INSERT INTO reference_heads (capture_definition_id, viewport, browser_key, current_revision, current_sha256)
                  SELECT d.id, 'desktop', $4, 1, a.sha256 FROM d, a RETURNING id, current_sha256)
       INSERT INTO reference_revisions (head_id, revision, kind, sha256, previous_revision, reviewer, browser_key, viewport, script_revision)
       SELECT id, 1, 'promote', current_sha256, 0, 'r', $4, 'desktop', 's' FROM h`,
      [scenarioId, outcome.approved, '1'.repeat(64), baseConfig.browserKey]);
  }

  const finished = new Promise<{ code: number; out: string }>((resolve) => {
    execFile(process.execPath, ['scripts/vr-ci.mjs', '--url', url, '--project', name, '--env', 'test', '--timeout', '40'],
      { env: { ...process.env, VR_TOKEN: '', VR_RETRY_SECONDS: '20' } },
      (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
  });

  let item: { id: string; run_id: string } | undefined;
  for (let i = 0; i < 200 && !item; i++) {
    item = (await t.db.query('SELECT i.id, i.run_id FROM run_items i JOIN runs r ON r.id = i.run_id WHERE r.project_id = $1', [projectId])).rows[0];
    if (!item) await new Promise((r) => setTimeout(r, 50));
  }
  if (!item) throw new Error(`the CI script started no run: ${(await finished).out}`);
  let order = 0;
  for (const { status, count } of outcome.captures) {
    // Later groups are newer, so the capture list (newest first) puts earlier groups on later pages.
    await t.db.query(
      `WITH d AS (INSERT INTO capture_definitions (scenario_id, key) SELECT $1, 'c' || $5::int || '-' || n FROM generate_series(1, $6::int) n RETURNING id)
       INSERT INTO captures (run_id, run_item_id, capture_definition_id, viewport, browser_key, status, created_at)
       SELECT $2, $3, d.id, 'desktop', 'b', $4, now() + $5::int * interval '1 minute' FROM d`,
      [scenarioId, item.run_id, item.id, status, order++, count]);
  }
  await t.db.query('UPDATE run_items SET status = $2, finished_at = now() WHERE id = $1', [item.id, outcome.itemStatus ?? 'done']);
  await t.db.query('UPDATE runs SET status = $2, finished_at = now() WHERE id = $1', [item.run_id, outcome.runStatus ?? 'completed']);
  return { ...(await finished), runId: item.run_id };
}

const verdict = async (runId: string) => (await app.inject({ url: `/api/runs/${runId}/verdict` })).json();

describe.concurrent('run outcome in lists', () => {
  it.each([
    ['clean', { captures: [{ status: 'passed', count: 2 }] }, { outcome: 'passed', toReview: 0, notPromoted: 0, failed: 0, missing: 0 }],
    ['changed', { captures: [{ status: 'visual_change', count: 1 }, { status: 'passed', count: 1 }] }, { outcome: 'needs_review', toReview: 1 }],
    ['first', { captures: [{ status: 'missing_reference', count: 2 }] }, { outcome: 'needs_review', toReview: 2 }],
    ['broken', { captures: [], itemStatus: 'script_failure' }, { outcome: 'failed', failed: 1 }],
    ['empty', { captures: [] }, { outcome: 'incomplete' }],
    ['lost', { captures: [{ status: 'passed', count: 1 }], approved: 'cart' }, { outcome: 'incomplete', missing: 1 }],
    ['stopped', { captures: [{ status: 'passed', count: 1 }], itemStatus: 'cancelled', runStatus: 'cancelled' }, { outcome: 'cancelled' }],
  ] as [string, Outcome, object][])('%s: is the same in the runs list, on the dashboard and on the run', async (name, outcome, want) => {
    const { runId } = await ci(`outcome-${name}`, outcome);
    const get = async (u: string) => (await app.inject({ url: u })).json();
    expect(await get(`/api/runs/${runId}`)).toMatchObject(want);
    expect((await get('/api/runs?limit=200')).find((r: any) => r.id === runId)).toMatchObject(want);
    expect((await get('/api/dashboard')).projects.find((p: any) => p.name === `outcome-${name}`).last_run).toMatchObject({ id: runId, ...want });
  });

  it('passes once the changes were promoted, and links to the run that still waits', async () => {
    const { runId } = await ci('outcome-promoted', { captures: [{ status: 'visual_change', count: 1 }] });
    const project = async () => (await app.inject({ url: '/api/dashboard' })).json().projects.find((p: any) => p.name === 'outcome-promoted');
    // A later run of something else does not hide what waits in this one.
    await t.db.query(`INSERT INTO runs (project_id, environment, base_url, status, created_at) SELECT project_id, 'test', 'http://x', 'completed', now() + interval '1 hour' FROM runs WHERE id = $1`, [runId]);
    expect(await project()).toMatchObject({ pending_review: 1, review_run_id: runId });
    // Decided but not promoted: nothing is left to review, yet the run has not passed.
    for (const decision of ['approved', 'rejected']) {
      await t.db.query('UPDATE captures SET review_status = $2 WHERE run_id = $1', [runId, decision]);
      expect((await app.inject({ url: `/api/runs/${runId}` })).json()).toMatchObject({ outcome: 'reviewed', toReview: 0, notPromoted: 1 });
      expect(await project()).toMatchObject({ pending_review: 0 });
      expect((await app.inject({ url: `/api/runs/${runId}/verdict` })).json().verdict).toBe('fail');
    }
    await t.db.query(`UPDATE captures SET review_status = 'promoted' WHERE run_id = $1`, [runId]);
    expect((await app.inject({ url: `/api/runs/${runId}` })).json()).toMatchObject({ outcome: 'passed', toReview: 0 });
    expect(await project()).toMatchObject({ pending_review: 0, review_run_id: null });
  });
});

describe.concurrent('CI verdict', () => {
  it('exits 0 when every capture passed', async () => {
    const r = await ci('all-passed', { captures: [{ status: 'passed', count: 3 }] });
    expect(r.code, r.out).toBe(0);
    expect(await verdict(r.runId)).toMatchObject({ verdict: 'pass', captureCounts: { passed: 3 } });
  });

  it('exits 1 for one change hidden behind more than 500 passing captures', async () => {
    const r = await ci('large-run', { captures: [{ status: 'visual_change', count: 1 }, { status: 'passed', count: 600 }] });
    expect(r.code, r.out).toBe(1);
    expect(await verdict(r.runId)).toMatchObject({ verdict: 'fail', captureCounts: { visual_change: 1, passed: 600 } });
  });

  it('exits 2 for a cancelled run, even when everything captured so far passed', async () => {
    const r = await ci('cancelled', { captures: [{ status: 'passed', count: 2 }], itemStatus: 'cancelled', runStatus: 'cancelled' });
    expect(r.code, r.out).toBe(2);
    expect(await verdict(r.runId)).toMatchObject({ verdict: 'incomplete' });
  });

  it('exits 2 when the run finished without taking any capture', async () => {
    const r = await ci('nothing-captured', { captures: [] });
    expect(r.code, r.out).toBe(2);
    expect(r.out).toMatch(/no captures/);
  });

  it('exits 2 and names an approved page that was not captured', async () => {
    const r = await ci('page-lost', { captures: [{ status: 'passed', count: 2 }], approved: 'cart' });
    expect(r.code, r.out).toBe(2);
    expect(r.out).toMatch(/not captured: Shop \/ cart \[desktop\]/);
  });

  it('exits 1 and names the scenario when a script failed', async () => {
    const r = await ci('script-failed', { captures: [{ status: 'passed', count: 1 }], itemStatus: 'script_failure' });
    expect(r.code, r.out).toBe(1);
    expect(r.out).toMatch(/script_failure: Shop \[desktop\]/);
  });

  it('reports a run that is still going as pending, and 404 for an unknown run', async () => {
    const projectId = (await t.db.query(`INSERT INTO projects (name) VALUES ('still-going') RETURNING id`)).rows[0].id;
    const runId = (await t.db.query(
      `INSERT INTO runs (project_id, environment, base_url, status) VALUES ($1, 'test', 'http://x', 'running') RETURNING id`, [projectId])).rows[0].id;
    expect(await verdict(runId)).toMatchObject({ verdict: 'pending' });
    expect((await app.inject({ url: '/api/runs/00000000-0000-4000-8000-000000000000/verdict' })).statusCode).toBe(404);
  });
});

describe('approved pages a run did not capture', () => {
  const A = '0'.repeat(64);
  /** A project with one scenario and approved references, each "key viewport [browser]", approved an hour ago. */
  const setup = async (name: string, refs: string[]) => {
    await t.db.query(`INSERT INTO artifacts (sha256, size_bytes, mime) VALUES ($1, 1, 'image/png') ON CONFLICT DO NOTHING`, [A]);
    const settings = { environments: { test: { baseUrl: 'http://app.test' } } };
    const project = (await t.db.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id', [name, settings])).rows[0].id as string;
    const scenario = (await t.db.query(
      `INSERT INTO scenarios (project_id, name, script_path, viewports) VALUES ($1, 'Shop', $2, '{desktop,mobile}') RETURNING id`, [project, `${name}.mjs`])).rows[0].id as string;
    for (const ref of refs) await approve(scenario, ref, '1 hour');
    return { project, scenario };
  };
  const definition = async (scenario: string, key: string) => (await t.db.query(
    `INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, $2) ON CONFLICT (scenario_id, key) DO UPDATE SET key = EXCLUDED.key RETURNING id`, [scenario, key])).rows[0].id;
  const approve = async (scenario: string, ref: string, ago: string) => {
    const [key, viewport, browser = baseConfig.browserKey] = ref.split(' ');
    const head = (await t.db.query(
      `INSERT INTO reference_heads (capture_definition_id, viewport, browser_key, current_revision, current_sha256) VALUES ($1, $2, $3, 1, $4) RETURNING id`,
      [await definition(scenario, key), viewport, browser, A])).rows[0].id;
    await t.db.query(
      `INSERT INTO reference_revisions (head_id, revision, kind, sha256, previous_revision, reviewer, browser_key, viewport, script_revision, created_at)
       VALUES ($1, 1, 'promote', $2, 0, 'r', $3, $4, 's', now() - $5::interval)`, [head, A, browser, viewport, ago]);
  };
  /** Starts a run through the API, then plays the worker: records passing captures and finishes each scenario run. */
  const run = async (p: { project: string; scenario: string }, captured: string[], body: object = {}, failViewport?: string) => {
    const res = await app.inject({ method: 'POST', url: `/api/projects/${p.project}/runs`, payload: { environment: 'test', ...body } });
    const id = res.json().id as string;
    const items = (await t.db.query('SELECT id, viewport, browser_key FROM run_items WHERE run_id = $1', [id])).rows;
    for (const c of captured) {
      const [key, viewport] = c.split(' ');
      const item = items.find((i) => i.viewport === viewport);
      await t.db.query(
        `INSERT INTO captures (run_id, run_item_id, capture_definition_id, viewport, browser_key, status) VALUES ($1, $2, $3, $4, $5, 'passed')`,
        [id, item.id, await definition(p.scenario, key), viewport, item.browser_key]);
    }
    for (const i of items) await t.db.query('UPDATE run_items SET status = $2 WHERE id = $1', [i.id, i.viewport === failViewport ? 'script_failure' : 'done']);
    await t.db.query(`UPDATE runs SET status = 'completed' WHERE id = $1`, [id]);
    return id;
  };
  const retirement = (headIds: string[], retired: boolean) =>
    app.inject({ method: 'POST', url: '/api/references/retirement', payload: { headIds, retired, comment: 'gone' } });

  it('makes the run incomplete and names the page', async () => {
    const p = await setup('lost-step', ['home desktop', 'home mobile', 'cart desktop', 'cart mobile']);
    const v = await verdict(await run(p, ['home desktop', 'home mobile', 'cart desktop']));
    expect(v).toMatchObject({ verdict: 'incomplete', missingReferences: [{ scenario: 'Shop', key: 'cart', viewport: 'mobile' }] });
    expect(v.reasons).toEqual(['1 approved page(s) were not captured']);
    expect(await verdict(await run(p, ['home desktop', 'home mobile', 'cart desktop', 'cart mobile']))).toMatchObject({ verdict: 'pass', missingReferences: [] });
  });

  it('notices a screen size taken off a scenario, but not one the run was not asked for', async () => {
    const p = await setup('lost-size', ['home desktop', 'home mobile']);
    expect(await verdict(await run(p, ['home desktop'], { viewports: ['desktop'] }))).toMatchObject({ verdict: 'pass' });
    await t.db.query(`UPDATE scenarios SET viewports = '{desktop}' WHERE id = $1`, [p.scenario]);
    expect(await verdict(await run(p, ['home desktop']))).toMatchObject({ verdict: 'incomplete', missingReferences: [{ viewport: 'mobile' }] });
  });

  it('keeps a failed script a failure instead of also calling its pages missing', async () => {
    const p = await setup('failed-script', ['home desktop', 'home mobile']);
    expect(await verdict(await run(p, ['home desktop'], {}, 'mobile'))).toMatchObject({ verdict: 'fail', missingReferences: [] });
  });

  it('ignores references for another browser and ones first approved after the run', async () => {
    const p = await setup('not-expected', ['home desktop', 'home mobile', 'old desktop another-browser']);
    const id = await run(p, ['home desktop', 'home mobile']);
    await approve(p.scenario, 'later desktop', '-1 minute');
    expect(await verdict(id)).toMatchObject({ verdict: 'pass' });
  });

  it('stops expecting a retired page, keeps its reference, and can bring it back', async () => {
    const p = await setup('retire', ['home desktop', 'home mobile', 'cart desktop']);
    const id = await run(p, ['home desktop', 'home mobile']);
    const { headId } = (await verdict(id)).missingReferences[0];
    expect((await retirement([headId], true)).json()).toEqual({ changed: 1 });
    expect((await retirement([headId], true)).json()).toEqual({ changed: 0 });
    expect(await verdict(id)).toMatchObject({ verdict: 'pass' });
    const listed = (await app.inject({ url: `/api/references?projectId=${p.project}` })).json().find((h: any) => h.id === headId);
    expect(listed).toMatchObject({ current_revision: 1, retired_at: expect.any(String) });
    const log = (await t.db.query(`SELECT action, details FROM audit_events WHERE target = $1`, [headId])).rows;
    expect(log).toEqual([{ action: 'reference.retire', details: { comment: 'gone' } }]);
    await retirement([headId], false);
    expect(await verdict(id)).toMatchObject({ verdict: 'incomplete' });
  });

  it('changes nothing when one of the references does not exist, and needs the reviewer role', async () => {
    const p = await setup('retire-bad', ['home desktop']);
    const head = (await app.inject({ url: `/api/references?projectId=${p.project}` })).json()[0];
    expect((await retirement([head.id, '00000000-0000-4000-8000-000000000000'], true)).statusCode).toBe(400);
    expect((await app.inject({ url: `/api/references?projectId=${p.project}` })).json()[0].retired_at).toBeNull();
    expect(requirementFor('POST', '/api/references/retirement')).toBe('reviewer');
  });
});

describe('the CI script on a connection that fails', () => {
  /** Runs the CI script against this address. */
  const against = (address: string, env: Record<string, string> = {}, project = 'any') => new Promise<{ code: number; out: string }>((resolve) => {
    execFile(process.execPath, ['scripts/vr-ci.mjs', '--url', address, '--project', project, '--env', 'test', '--timeout', '40'],
      { env: { ...process.env, VR_TOKEN: '', VR_RETRY_SECONDS: '20', ...env } }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
  });

  it('prints failures with one cause together, and passes on a preview address', async () => {
    const settings = { environments: { test: { baseUrl: 'http://app.test' } }, previewHosts: ['*.preview.test'] };
    const projectId = (await t.db.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id', ['grouped', settings])).rows[0].id;
    for (const n of ['a', 'b', 'c']) await t.db.query(`INSERT INTO scenarios (project_id, name, script_path) VALUES ($1, $2, $3)`, [projectId, n, `grouped-${n}.mjs`]);
    const result = new Promise<{ code: number; out: string }>((resolve) => {
      execFile(process.execPath, ['scripts/vr-ci.mjs', '--url', url, '--project', 'grouped', '--env', 'test', '--timeout', '40', '--base-url', 'https://pr-1.preview.test/'],
        { env: { ...process.env, VR_TOKEN: '' } }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
    });
    await expect.poll(async () => (await t.db.query('SELECT base_url FROM runs WHERE project_id = $1', [projectId])).rows, { timeout: 20_000 }).toEqual([{ base_url: 'https://pr-1.preview.test' }]);
    await t.db.query(`UPDATE run_items i SET status = 'script_failure', finished_at = now(), error = CASE s.name WHEN 'c' THEN 'the cart is empty' ELSE 'no element ' || s.id END,
        diagnostics = CASE s.name WHEN 'c' THEN '{}'::jsonb ELSE '{"failedRequests": ["GET /api/session 503"]}'::jsonb END
       FROM scenarios s WHERE s.id = i.scenario_id AND s.project_id = $1`, [projectId]);
    await t.db.query(`UPDATE runs SET status = 'completed', finished_at = now() WHERE project_id = $1`, [projectId]);
    const { code, out } = await result;
    expect(code, out).toBe(1);
    expect(out).toContain('2 scenario runs failed: GET /api/session 503\n    a [desktop], b [desktop]\n');
    expect(out).toContain('script_failure: c [desktop] the cart is empty');
    expect(out).not.toContain('no element');
  });

  it('starts one run although the answer got lost, rides out a restart of the server, and reports the result', async () => {
    const settings = { environments: { test: { baseUrl: 'http://app.test' } } };
    const projectId = (await t.db.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id', ['shaky', settings])).rows[0].id;
    await t.db.query(`INSERT INTO scenarios (project_id, name, script_path) VALUES ($1, 'Shop', 'shaky.mjs')`, [projectId]);
    let posts = 0, failures = 0;
    const proxy = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => void (async () => {
        const start = req.method === 'POST' && req.url!.endsWith('/runs');
        // While the run is watched: once a proxy's error page, once no connection at all.
        if (/\/api\/runs\/[^/]+$/.test(req.url!) && failures < 2) { failures++; if (failures === 1) { res.statusCode = 502; res.end('<html>bad gateway'); } else req.socket.destroy(); return; }
        const r = await fetch(url + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !['host', 'connection', 'content-length'].includes(k))) as Record<string, string>, body: chunks.length ? Buffer.concat(chunks) : undefined });
        const body = await r.text();
        // The server did it, but nobody hears about it.
        if (start && ++posts === 1) { req.socket.destroy(); return; }
        res.writeHead(r.status, { 'content-type': 'application/json' });
        res.end(body);
      })());
    });
    await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
    const result = against(`http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, {}, 'shaky');
    for (let i = 0; i < 200 && posts < 2; i++) await new Promise((r) => setTimeout(r, 50));
    await t.db.query(`UPDATE run_items SET status = 'timed_out', error = 'scenario exceeded 1 ms' WHERE run_id IN (SELECT id FROM runs WHERE project_id = $1)`, [projectId]);
    await t.db.query(`UPDATE runs SET status = 'completed', finished_at = now() WHERE project_id = $1`, [projectId]);
    const { code, out } = await result;
    proxy.close();
    expect(posts).toBe(2);
    expect(failures).toBe(2);
    expect((await t.db.query('SELECT count(*)::int AS n FROM runs WHERE project_id = $1', [projectId])).rows[0].n).toBe(1);
    expect(code, out).toBe(1);
    expect(out).toMatch(/timed_out: Shop \[desktop\] scenario exceeded/);
  });

  it('exits 2 when the server stays away, and at once when the token is wrong', async () => {
    const gone = await against('http://127.0.0.1:1', { VR_RETRY_SECONDS: '2' });
    expect(gone.code).toBe(2);
    expect(gone.out).toContain('trying again');
    await t.db.query(`INSERT INTO api_tokens (name, role, token_hash, created_by) VALUES ('real', 'admin', $1, 't')`, [hashToken(generateToken())]);
    try {
      const wrong = await against(url, { VR_TOKEN: 'vrt_not-a-token' });
      expect(wrong.code).toBe(2);
      expect(wrong.out).toContain('sign in with an API token');
      expect(wrong.out).not.toContain('trying again');
    } finally { await t.db.query('DELETE FROM api_tokens'); }
  });
});
