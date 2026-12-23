import { execFile } from 'node:child_process';
import { mkdir, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { config as baseConfig } from '../src/server/config.js';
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
}

/** Runs the real CI script against the real API; this function plays the worker and records the given outcome. */
async function ci(name: string, outcome: Outcome): Promise<{ code: number; out: string; runId: string }> {
  const settings = { environments: { test: { baseUrl: 'http://app.test' } } };
  const projectId = (await t.db.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id', [name, settings])).rows[0].id;
  const scenarioId = (await t.db.query(
    'INSERT INTO scenarios (project_id, name, script_path) VALUES ($1, $2, $3) RETURNING id', [projectId, 'Shop', `${name}.mjs`])).rows[0].id;

  const finished = new Promise<{ code: number; out: string }>((resolve) => {
    execFile(process.execPath, ['scripts/vr-ci.mjs', '--url', url, '--project', name, '--env', 'test', '--timeout', '40'],
      { env: { ...process.env, VR_TOKEN: '' } },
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
