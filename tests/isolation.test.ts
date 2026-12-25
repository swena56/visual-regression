// Runs real scenario scripts through the real worker, database and browser, and checks that a bad script or a lost
// worker can neither harm the server nor produce a green result.
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { readdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchBrowser } from '../src/server/capture/engine.js';
import { config as baseConfig, type Config } from '../src/server/config.js';
import type { Db } from '../src/server/db/index.js';
import { claimItem, JobWorker, recoverOrphans } from '../src/server/jobs/worker.js';
import { redactor } from '../src/server/jobs/executor.js';
import { scriptEnvironment } from '../src/server/jobs/hostProcess.js';
import { runStep } from '../src/server/recorder/runner.js';
import { withDefaults } from '../src/server/routes/schemas.js';
import { encryptSecret } from '../src/server/security/secrets.js';
import { promoteCaptures } from '../src/server/services/references.js';
import { createRun } from '../src/server/services/runs.js';
import { runVerdict } from '../src/server/services/verdict.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { OWNER_FILE, ownerTag } from '../src/server/jobs/processTree.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

process.env.SECRET_KEY ??= 'isolation-test-secret-key';
let t: TestDatabase;
let site: Server;
let config: Config;
let store: ArtifactStore;
let projectId: string;
let color = '#336699';
const scenarios: Record<string, string> = {};
const logs: string[] = [];

const SCRIPTS: Record<string, string> = {
  stray: `await page.goto(baseUrl); setTimeout(() => { throw new Error('stray boom'); }, 50); await new Promise(() => {});`,
  loop: `await page.goto(baseUrl); for (;;) {}`,
  exits: `await page.goto(baseUrl); process.exit(0);`,
  secrets: `log('env ' + JSON.stringify(Object.keys(process.env))); log('token is ' + env.API_TOKEN); await page.goto(baseUrl); await capture('home');`,
  locale: `await page.goto(baseUrl);
    log(await page.evaluate(() => [navigator.language, (1234.5).toLocaleString(), new Date(0).toLocaleDateString()].join(' | ')));
    const r = await page.goto(baseUrl + '/headers'); log('header ' + await r.text());`,
  ignored: `await page.goto(baseUrl); await capture('home', { ignoreRegions: [{ x: 0, y: 0, width: 100, height: 100 }] });`,
  slow: `await page.goto(baseUrl); await capture('home'); await new Promise((r) => setTimeout(r, 60_000));`,
};

beforeAll(async () => {
  t = await startTestDatabase();
  site = createServer((req, res) => {
    if (req.url === '/headers') { res.end(req.headers['accept-language'] ?? ''); return; }
    res.setHeader('content-type', 'text/html');
    res.end(`<body style="margin:0"><div style="width:200px;height:50px;background:${color}"></div><p>Hello</p></body>`);
  });
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-iso-'));
  config = { ...baseConfig, dataDir, scriptsDir: path.join(dataDir, 'scripts'), browserKey: 'iso', workerConcurrency: 2 };
  await mkdir(config.scriptsDir, { recursive: true });
  store = new ArtifactStore(dataDir);
  await store.init();
  const settings = {
    environments: { test: { baseUrl: `http://127.0.0.1:${(site.address() as AddressInfo).port}` } },
    viewports: { small: { width: 400, height: 300 } },
    locale: 'de-DE', scriptTimeoutMs: 6000, stability: { frames: 2, settleMs: 0, maxAttempts: 2 },
    secretEnv: { API_TOKEN: encryptSecret('hunter2-very-secret') },
  };
  projectId = (await t.db.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id', ['Isolation', settings])).rows[0].id;
  for (const [name, body] of Object.entries(SCRIPTS)) {
    await writeFile(path.join(config.scriptsDir, `${name}.mjs`),
      `import { defineScenario } from '@visual-regression/sdk';\nexport default defineScenario({ name: '${name}', run: async ({ page, capture, log, env, baseUrl }) => {\n${body}\n} });\n`);
    scenarios[name] = (await t.db.query(
      `INSERT INTO scenarios (project_id, name, script_path, viewports) VALUES ($1, $2, $3, '{small}') RETURNING id`, [projectId, name, `${name}.mjs`])).rows[0].id;
  }
});
/** Browser profiles that belong to this process. Other tests may be running next to it. */
const runFolders = () => readdirSync(os.tmpdir()).filter((f) => f.startsWith('vr-run-')).filter((f) => {
  try { return readFileSync(path.join(os.tmpdir(), f, OWNER_FILE), 'utf8') === ownerTag(); } catch { return false; }
});
afterAll(async () => {
  await t?.stop();
  site?.close();
  if (config) await rm(config.dataDir, { recursive: true, force: true });
});

const start = async (...names: string[]) => {
  const { settings } = (await t.db.query('SELECT settings FROM projects WHERE id = $1', [projectId])).rows[0];
  return (await createRun(t.db, {
    projectId, settings: withDefaults(settings), environment: 'test', scenarioIds: names.map((n) => scenarios[n]), priority: 0, requestedBy: 'test', browserKey: 'iso',
  })).id;
};
const worker = (db: Db = t.db, overrides: Partial<Config> = {}) => new JobWorker({ db, store, config: { ...config, ...overrides }, log: (m) => logs.push(m) });
const until = async (check: () => Promise<boolean>, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting; worker log:\n${logs.join('\n')}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};
const finished = (runId: string) => until(async () => (await t.db.query('SELECT status FROM runs WHERE id = $1', [runId])).rows[0].status === 'completed');
const itemsOf = async (runId: string) => Object.fromEntries((await t.db.query(
  'SELECT s.name, i.status, i.error, i.diagnostics, i.attempts FROM run_items i JOIN scenarios s ON s.id = i.scenario_id WHERE run_id = $1', [runId])).rows.map((r) => [r.name, r]));
const capturesOf = async (runId: string) => (await t.db.query('SELECT * FROM captures WHERE run_id = $1', [runId])).rows;

describe('scenario scripts run apart from the server', () => {
  it('contains stray errors, endless loops and process.exit, and keeps the server responsive', async () => {
    let worst = 0, last = Date.now();
    const tick = setInterval(() => { worst = Math.max(worst, Date.now() - last); last = Date.now(); }, 20);
    const runId = await start('stray', 'loop', 'exits');
    const w = worker();
    await w.start();
    await finished(runId);
    clearInterval(tick);
    await w.stop();
    const items = await itemsOf(runId);
    expect(items.stray).toMatchObject({ status: 'script_failure', error: expect.stringContaining('stray boom') });
    expect(items.loop).toMatchObject({ status: 'timed_out', error: 'scenario exceeded 6000 ms' });
    expect(items.exits).toMatchObject({ status: 'script_failure', error: expect.stringContaining('ended its own process') });
    // The endless loop alone would have blocked an in-process server for its whole 6 s limit.
    expect(worst).toBeLessThan(3000);
    expect((await runVerdict(t.db, runId))!.verdict).toBe('fail');
  });

  it('gives a script its variables but none of the server\'s, hides secret values, and follows the locale', async () => {
    const runId = await start('secrets', 'locale');
    const w = worker();
    await w.start();
    await finished(runId);
    await w.stop();
    const items = await itemsOf(runId);
    expect(items.secrets.status, items.secrets.error).toBe('done');
    const text = JSON.stringify(items.secrets.diagnostics);
    expect(text).toContain('token is [secret]');
    expect(text).not.toContain('hunter2');
    expect(text).toContain('PATH');
    expect(text).not.toMatch(/SECRET_KEY|DATABASE_URL|GITHUB_TOKEN|ANTHROPIC/);
    expect(items.locale.diagnostics.logs).toEqual(['de-DE | 1.234,5 | 1.1.1970', 'header de-DE,de;q=0.9']);
    expect((await capturesOf(runId))[0].browser_version).toMatch(/Chrome\/\d+/);
    // Browser profiles of finished and killed runs are gone.
    expect(runFolders()).toEqual([]);
  });

  it('stores the mismatch with and without ignored areas', async () => {
    const w = worker();
    await w.start();
    const first = await start('ignored');
    await finished(first);
    const [c] = await capturesOf(first);
    await promoteCaptures(t.db, { items: [{ captureId: c.id, expectedRevision: 0 }], reviewer: 'r', comment: '' });
    color = '#aa3300';
    const second = await start('ignored');
    await finished(second);
    color = '#336699';
    await w.stop();
    // The 200x50 box changed; its left half is inside the ignored area.
    expect((await capturesOf(second))[0]).toMatchObject({ status: 'visual_change', mismatch_pixels: 5000, raw_mismatch_pixels: 10_000 });
  });

  it('passes on only the variables a browser and a script need', () => {
    expect(scriptEnvironment({ PATH: '/bin', SECRET_KEY: 'x', DATABASE_URL: 'y', OIDC_CLIENT_SECRET: 'z', CHROMIUM_NO_SANDBOX: 'true', LC_ALL: 'C' }, '/t'))
      .toEqual({ PATH: '/bin', CHROMIUM_NO_SANDBOX: 'true', LC_ALL: 'C', TMPDIR: '/t', TEMP: '/t', TMP: '/t' });
    expect(redactor(['p@ss word', 'ab'])('?q=p%40ss%20word p@ss word ab')).toBe('?q=[secret] [secret] ab');
  });
});

describe('custom code in the recorder and step debugger', () => {
  it('cannot freeze or end the server or read its secrets, and the session goes on afterwards', async () => {
    const browser = await launchBrowser(config);
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 640, height: 480 });
      const mocks: unknown[] = [];
      const step = (code: string) => runStep(page, { type: 'customJs', code }, {
        baseUrl: `http://127.0.0.1:${(site.address() as AddressInfo).port}`, env: { NAME: 'value' }, scriptTimeoutMs: 1500, addMock: (m) => mocks.push(m),
      });
      let worst = 0, last = Date.now();
      const tick = setInterval(() => { worst = Math.max(worst, Date.now() - last); last = Date.now(); }, 20);
      await expect(step('for (;;) {}')).rejects.toThrow('did not finish within 1.5 s');
      clearInterval(tick);
      expect(worst).toBeLessThan(1000);
      await expect(step('process.exit(3)')).rejects.toThrow('ended its own process');
      await expect(step('setTimeout(() => { throw new Error("stray") }, 10); await new Promise(() => {});')).rejects.toThrow('stray');
      await expect(step('this is not code')).rejects.toThrow('does not compile');
      const detail = await step(`await page.goto(baseUrl); await actions.mockResponse({ urlIncludes: '/x', status: 200, contentType: 'text/plain', body: '' });
        log(env.NAME + ' ' + String(process.env.SECRET_KEY) + ' ' + await page.evaluate(() => innerWidth)); await capture('shot');`);
      expect(detail).toBe('custom code ran; checkpoints acknowledged: shot; log: value undefined 640');
      expect(mocks).toHaveLength(1);
      // The session's own page went where the code sent it.
      expect(await page.$eval('p', (el) => el.textContent)).toBe('Hello');
    } finally {
      await browser.close();
    }
  });
});

describe('several workers on one queue', () => {
  it('does not take over an item another worker is still running, and drops results from a worker that lost its item', async () => {
    const runId = await start('ignored');
    const item = (await claimItem(t.db, 'worker-a'))!;
    // A second server starts: nothing is stale, so nothing is touched.
    expect(await recoverOrphans({ db: t.db, config }, config.orphanTimeoutMs)).toBe(0);
    // Worker A stops answering; B takes the item over after the timeout.
    await t.db.query(`UPDATE run_items SET heartbeat_at = now() - interval '10 minutes' WHERE id = $1`, [item.id]);
    expect(await recoverOrphans({ db: t.db, config }, config.orphanTimeoutMs)).toBe(1);
    expect((await claimItem(t.db, 'worker-b'))!.id).toBe(item.id);

    const { executeRunItem } = await import('../src/server/jobs/executor.js');
    await expect(executeRunItem({ db: t.db, store, config, log: () => undefined }, item, new AbortController().signal)).rejects.toThrow('another worker took over');
    expect(await capturesOf(runId)).toEqual([]);
    expect((await t.db.query('SELECT status, worker_id FROM run_items WHERE id = $1', [item.id])).rows[0]).toEqual({ status: 'running', worker_id: 'worker-b' });
    await t.db.query(`UPDATE run_items SET status = 'infra_failure' WHERE id = $1`, [item.id]);
    await t.db.query(`UPDATE runs SET status = 'completed', finished_at = now() WHERE id = $1`, [runId]);
  });

  it('hands running items back when the server stops, and the next worker completes them', async () => {
    const runId = await start('slow');
    const a = worker();
    await a.start();
    await until(async () => (await capturesOf(runId)).length === 1);
    const stopping = Date.now();
    await a.stop(0);
    expect(Date.now() - stopping).toBeLessThan(5000);
    expect((await itemsOf(runId)).slow).toMatchObject({ status: 'queued', attempts: 0 });
    expect(await capturesOf(runId)).toEqual([]);
    await t.db.query('UPDATE runs SET cancel_requested = true WHERE id = $1', [runId]);
    // A cancelled run with items back in the queue is closed instead of waiting forever.
    await recoverOrphans({ db: t.db, config }, config.orphanTimeoutMs);
    expect((await t.db.query('SELECT status FROM runs WHERE id = $1', [runId])).rows[0].status).toBe('cancelled');
  });

  /** The database, out of reach whenever `down` says so: for statements and for transactions. */
  const breakable = (down: () => boolean) => new Proxy(t.db, {
    get: (target, key) => (key === 'query' || key === 'connect'
      ? (...args: unknown[]) => (down() ? Promise.reject(new Error('connection refused')) : (target[key] as (...a: unknown[]) => Promise<unknown>).apply(target, args))
      : Reflect.get(target, key)),
  }) as Db;

  it('saves the result after an outage shorter than the lease', async () => {
    const runId = await start('slow');
    let down = false;
    const w = worker(breakable(() => down), { workerConcurrency: 1 });
    logs.length = 0;
    await w.start();
    await until(async () => (await capturesOf(runId)).length === 1);
    down = true;
    await until(async () => logs.some((l) => l.includes('could not be saved, trying again')));
    down = false;
    await until(async () => (await itemsOf(runId)).slow.status !== 'running');
    await w.stop(0);
    expect((await itemsOf(runId)).slow).toMatchObject({ status: 'timed_out', attempts: 1 });
    expect((await runVerdict(t.db, runId))!.verdict).toBe('fail');
  });

  it('never turns green when the database goes away in the middle of a run', async () => {
    const runId = await start('slow');
    let down = false;
    const flaky = breakable(() => down);
    // One loop, so the first error it reports is about this item.
    const w = worker(flaky, { workerConcurrency: 1 });
    logs.length = 0;
    await w.start();
    await until(async () => (await capturesOf(runId)).length === 1);
    down = true;
    // The script now runs into its own time limit while nothing can be written.
    await until(async () => logs.some((l) => l.includes('loop error: connection refused')));
    down = false;
    await w.stop(0);
    expect((await runVerdict(t.db, runId))!.verdict).toBe('pending');
    await t.db.query(`UPDATE run_items SET heartbeat_at = now() - interval '10 minutes' WHERE run_id = $1`, [runId]);
    await recoverOrphans({ db: t.db, config }, config.orphanTimeoutMs);
    expect((await runVerdict(t.db, runId))).toMatchObject({ verdict: 'fail', failedItems: [{ status: 'infra_failure' }] });
  });
});
