// Things that go wrong while scenarios run, caused on purpose, with the real worker, script processes and browser.
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { recoverOrphans, JobWorker } from '../src/server/jobs/worker.js';
import { reapOrphans } from '../src/server/jobs/processTree.js';
import { bubblewrapWorks } from '../src/server/jobs/sandbox.js';
import { expireDiagnostics } from '../src/server/services/diagnostics.js';
import { runVerdict } from '../src/server/services/verdict.js';
import { startLive, type Live } from './helpers/live.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = (body: string) => `import { defineScenario } from '@visual-regression/sdk';
export default defineScenario({ name: 'x', run: async ({ page, capture, actions, log, env, baseUrl }) => {\n${body}\n} });\n`;

let live: Live;
let resetAnswer = 200;
let resets: { method?: string; auth?: string }[] = [];
const FAULTS = path.join(repo, 'package.json');

beforeAll(async () => {
  live = await startLive({
    site: (req, res) => {
      const url = req.url ?? '/';
      if (url === '/reset') { resets.push({ method: req.method, auth: req.headers.authorization }); res.statusCode = resetAnswer; res.end(); return; }
      if (url === '/broken') { req.socket.destroy(); return; }
      if (url === '/missing.png' || url === '/font.woff2') { res.statusCode = 404; res.end(); return; }
      res.setHeader('content-type', 'text/html');
      if (url === '/clock') res.end(`<body style="margin:0"><h1>Shop</h1><p id="now"></p><script>setInterval(() => { now.textContent = 'Updated ' + (performance.now() | 0) % 60 + ' seconds ago ' + performance.now(); }, 15)</script></body>`);
      else if (url === '/spinner') res.end(`<body><div class="spinner" style="width:40px;height:40px;background:red"></div></body>`);
      else if (url === '/late') res.end(`<body><div class="spinner">loading</div><p>x</p><script>setTimeout(() => { document.querySelector('.spinner').remove(); window.ready = true; }, 400)</script></body>`);
      else if (url === '/img') res.end(`<body><img src="/missing.png?token=abc" width="10" height="10"></body>`);
      else if (url === '/endless') res.end(`<body style="margin:0"><div id="b" style="width:50px;height:50px;background:blue"></div><script>b.animate([{ transform: 'none' }, { transform: 'translateX(200px)' }], { duration: 700, iterations: Infinity })</script></body>`);
      else if (url === '/form') res.end(`<body><input id="user"><input id="pw" type="password"><p>customer-4711 hello</p><script>console.log('order for customer-4711'); console.log({ a: 1 });</script></body>`);
      else res.end(`<body style="margin:0"><h1>Home</h1></body>`);
    },
    settings: { scriptTimeoutMs: 8000, readiness: { timeoutMs: 1500 }, diagnostics: { redact: ['customer-\\d+'] } },
    scripts: {
      crash: script(`await page.goto(baseUrl); await actions.step('before the crash'); page.browser().process().kill('SIGKILL'); await page.evaluate(() => 1);`),
      hang: script(`await actions.step('open the page'); await page.goto(baseUrl); await actions.step('wait forever'); await new Promise(() => {});`),
      freeze: script(`await page.goto(baseUrl); await actions.step('spin'); for (;;) {}`),
      hog: script(`await page.goto(baseUrl); await page.evaluate(() => { window.keep = []; for (let i = 0; i < 60; i++) { const a = new Uint8Array(10e6); a.fill(i + 1); window.keep.push(a); } }); await new Promise((r) => setTimeout(r, 6000)); await capture('x');`),
      cut: script(`await page.goto(baseUrl + '/broken');`),
      clock: script(`await page.goto(baseUrl + '/clock'); await capture('clock');`),
      spinner: script(`await page.goto(baseUrl + '/spinner'); await capture('x', { waitForHidden: ['.spinner'] });`),
      late: script(`await page.goto(baseUrl + '/late'); await capture('x', { waitForHidden: ['.spinner'], waitForExpression: 'window.ready' });`),
      img: script(`await page.goto(baseUrl + '/img'); await capture('x');`),
      endless: script(`await page.goto(baseUrl + '/endless'); await capture('x');`),
      form: script(`await page.goto(baseUrl + '/form'); await page.type('#user', 'typed-name'); await page.type('#pw', 'typed-password');\n await actions.step('for customer-4711'); throw new Error('stop at customer-4711');`),
      home: script(`await page.goto(baseUrl); await capture('home');`),
      peek: script(`const fs = await import('node:fs'); const tried = {};
        for (const [name, f] of Object.entries({ project: ${JSON.stringify(FAULTS.replace('package.json', 'vitest.config.ts'))}, tests: ${JSON.stringify(path.join(repo, 'tests', 'faults.test.ts'))}, app: ${JSON.stringify(FAULTS)} })) { try { tried[name] = fs.readFileSync(f).length > 0; } catch (e) { tried[name] = e.code; } }
        try { fs.writeFileSync(${JSON.stringify(path.join(repo, 'src', 'written-by-script'))}, 'x'); tried.write = true; } catch (e) { tried.write = e.code; }
        tried.environment = fs.readdirSync('/proc').filter((d) => /^\\d+$/.test(d)).some((d) => { try { return fs.readFileSync('/proc/' + d + '/environ', 'latin1').includes('VITEST'); } catch { return false; } });
        log(JSON.stringify(tried));`),
      outside: script(`await page.goto(baseUrl); const r = await page.evaluate(async () => { const t = (u) => fetch(u, { mode: 'no-cors' }).then(() => 'reached', () => 'blocked'); return [await t('http://localhost:1/'), await t('http://blocked.example/')]; }); log(r.join()); await capture('x');`),
      long: script(`await page.goto(baseUrl); await actions.step('started'); await new Promise((r) => setTimeout(r, 5000)); await capture('home');`),
    },
  });
});
afterAll(async () => { await live?.stop(); });

const filesOf = async (item: string) => (await live.db.query('SELECT kind, name, sha256, capture_id FROM run_artifacts WHERE item_id = $1 ORDER BY kind, position', [item])).rows;
const change = async (change: Record<string, unknown>) => { await live.db.query('UPDATE projects SET settings = settings || $2 WHERE id = $1', [live.projectId, change]); };
const get = async (url: string) => (await live.app.inject({ method: 'GET', url }));
const until = async (check: () => Promise<boolean> | boolean, ms = 30_000) => {
  for (const end = Date.now() + ms; !(await check());) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 100));
  }
};

describe('failures of the browser and the script', () => {
  it('a browser that crashes is tried again, then reported as a problem of the infrastructure', async () => {
    const { id, item, captures } = await live.run('crash');
    expect(item).toMatchObject({ status: 'infra_failure', attempts: live.config.maxItemAttempts, error: expect.stringContaining('browser') });
    expect(captures).toEqual([]);
    expect((await runVerdict(live.db, id))!.verdict).toBe('fail');
    const d = (await get(`/api/run-items/${item.id}/diagnostics`)).json();
    expect(d.history.filter((h: { kind: string }) => h.kind === 'retry')).toHaveLength(live.config.maxItemAttempts - 1);
    expect(d.diagnostics.events.some((e: { text: string }) => e.text === 'before the crash')).toBe(true);
  });

  it('a scenario that takes too long is timed out, with a picture and a log of where it was', async () => {
    const { item } = await live.run('hang');
    expect(item).toMatchObject({ status: 'timed_out', attempts: 1, error: 'scenario exceeded 8000 ms' });
    expect(item.diagnostics.failedAt.step).toBe('wait forever');
    expect(item.diagnostics.phases.executing).toBeGreaterThan(5000);
    expect((await filesOf(item.id)).map((f) => [f.kind, f.name])).toEqual([['dom', 'The page when it failed'], ['step', 'wait forever']]);
    expect(item.resources.peakMemoryMb).toBeGreaterThan(50);
  });

  it('a script that blocks its own process is ended from outside, and what it had told is kept', async () => {
    const { item } = await live.run('freeze');
    expect(item).toMatchObject({ status: 'timed_out', diagnostics: { partial: true } });
    expect(item.diagnostics.events.at(-1)).toMatchObject({ kind: 'step', text: 'spin' });
    expect((await filesOf(item.id)).map((f) => f.name)).toEqual(['spin']);
  });

  it('a page that uses too much memory is stopped with the limit in the message', async () => {
    const before = live.config.runMemoryMb;
    live.config.runMemoryMb = 600;
    try {
      const { item } = await live.run('hog');
      expect(item).toMatchObject({ status: 'script_failure', error: expect.stringContaining('RUN_MEMORY_MB') });
      expect(item.resources.peakMemoryMb).toBeGreaterThan(600);
    } finally { live.config.runMemoryMb = before; }
  });

  it('a connection that is cut fails with the address and the request', async () => {
    const { item } = await live.run('cut');
    expect(item.status).toBe('script_failure');
    expect(item.diagnostics.network).toContainEqual(expect.objectContaining({ url: expect.stringContaining('/broken'), error: expect.stringMatching(/ERR_/) }));
  });
});

describe('screenshots that would not repeat', () => {
  it('are refused with the cause, both frames and the page, and cannot become a reference', async () => {
    const { captures: [c], item } = await live.run('clock');
    expect(c.status).toBe('unstable');
    expect(c.stability.advice[0]).toMatchObject({ cause: 'clock', selector: expect.stringContaining('now') });
    expect((await filesOf(item.id)).filter((f) => f.capture_id === c.id).map((f) => f.kind)).toEqual(['dom', 'frame_after', 'frame_before', 'frame_diff']);
    const r = await live.app.inject({ method: 'POST', url: '/api/promotions', payload: { items: [{ captureId: c.id, expectedRevision: 0 }] } });
    expect(r.statusCode).toBe(409);
    // Not even by going around the service.
    const head = (await live.db.query(`INSERT INTO reference_heads (capture_definition_id, viewport, browser_key) VALUES ($1, 'small', 'other') RETURNING id`, [c.capture_definition_id])).rows[0].id;
    await expect(live.db.query(
      `INSERT INTO reference_revisions (head_id, revision, kind, sha256, previous_revision, source_capture_id, reviewer, browser_key, viewport, script_revision) VALUES ($1, 1, 'promote', $2, 0, $3, 'x', 'other', 'small', 's')`,
      [head, c.current_sha256, c.id])).rejects.toThrow(/cannot become a reference/);
  });

  it('an endless animation is stopped, so the same image comes out twice', async () => {
    const a = await live.run('endless');
    const b = await live.run('endless');
    expect(a.captures[0].status).toBe('missing_reference');
    expect(b.captures[0].current_sha256).toBe(a.captures[0].current_sha256);
  });

  it('waits for the application, and names the condition that was not met', async () => {
    expect((await live.run('late')).captures[0].status).toBe('missing_reference');
    expect((await live.run('spinner')).item).toMatchObject({ status: 'script_failure', error: expect.stringContaining('".spinner" is still visible after 1500 ms') });
    const { item } = await live.run('img');
    expect(item.error).toMatch(/images did not finish loading: http.*missing\.png \(broken\)/);
    expect(item.error).not.toContain('token=');
  });
});

describe('what is recorded', () => {
  it('leaves out passwords, field contents and the project\'s own patterns', async () => {
    const { item } = await live.run('form');
    expect(item.status).toBe('script_failure');
    const dom = (await filesOf(item.id)).find((f) => f.kind === 'dom')!;
    const html = (await live.store.read(dom.sha256)).toString();
    const log = JSON.stringify((await live.db.query('SELECT text FROM run_events WHERE item_id = $1', [item.id])).rows);
    for (const text of [html, log, JSON.stringify(item.diagnostics)]) {
      expect(text).toContain('[redacted]');
      expect(text).not.toMatch(/customer-4711|typed-password/);
    }
    expect(html).not.toContain('typed-name');
    expect(html).not.toContain('<script');
    const res = await get(`/api/run-artifacts/${(await live.db.query(`SELECT id FROM run_artifacts WHERE item_id = $1 AND kind = 'dom'`, [item.id])).rows[0].id}`);
    expect(res.headers).toMatchObject({ 'content-type': 'text/plain; charset=utf-8', 'content-disposition': expect.stringContaining('attachment') });
    expect((await get(`/api/artifacts/${dom.sha256}`)).statusCode).toBe(404);
    const trace = (await get(`/api/run-items/${item.id}/trace`)).json();
    expect(trace.traceEvents.some((e: { ph: string; name: string }) => e.ph === 'X' && e.name.startsWith('GET http'))).toBe(true);
  });

  it('expires on its own, and nothing that is still used goes with it', async () => {
    const { item, captures: [c] } = await live.run('clock');
    await live.db.query(`UPDATE run_artifacts SET expires_at = now() - interval '1 minute' WHERE item_id = $1`, [item.id]);
    await live.db.query(`UPDATE artifacts SET created_at = now() - interval '2 days'`);
    const files = await filesOf(item.id);
    const r = await expireDiagnostics(live);
    expect(r.expired).toBe(4);
    expect(r.files).toBeGreaterThan(0);
    expect(await filesOf(item.id)).toEqual([]);
    const used = (await live.db.query('SELECT current_sha256 FROM captures WHERE id = $1', [c.id])).rows[0].current_sha256;
    await expect(live.store.read(used)).resolves.toBeInstanceOf(Buffer);
    const dom = files.find((f) => f.kind === 'dom')!;
    if (!(await live.db.query('SELECT 1 FROM run_artifacts WHERE sha256 = $1', [dom.sha256])).rowCount) await expect(live.store.read(dom.sha256)).rejects.toThrow();
  });
});

describe('policies', () => {
  it('blocks every host that is not allowed and says why', async () => {
    await change({ network: { mode: 'allowlist', allowedHosts: [] } });
    try {
      const { item, captures } = await live.run('outside');
      expect(item.status, item.error).toBe('done');
      expect(captures).toHaveLength(1);
      expect(item.diagnostics.logs).toEqual(['blocked,blocked']);
      expect(JSON.stringify(item.diagnostics.network)).toContain("blocked by the project's network policy");
    } finally { await change({ network: { mode: 'open' } }); }
  });

  it('resets test data before a scenario, and does not run it on data that was not reset', async () => {
    await change({ testData: { path: '/reset', method: 'POST', headers: { Authorization: 'Bearer ${RESET}' } }, env: { RESET: 'abc123' } });
    try {
      resets = [];
      expect((await live.run('home')).item.status).toBe('done');
      expect(resets).toEqual([{ method: 'POST', auth: 'Bearer abc123' }]);
      resetAnswer = 500;
      const { item, captures } = await live.run('home');
      expect(item).toMatchObject({ status: 'script_failure', error: expect.stringMatching(/test data could not be reset: POST .*\/reset answered 500/) });
      expect(captures).toEqual([]);
    } finally { resetAnswer = 200; await live.db.query(`UPDATE projects SET settings = settings - 'testData' WHERE id = $1`, [live.projectId]); }
  });

  it.skipIf(!bubblewrapWorks().ok)('a sandboxed script sees neither the server\'s files nor its environment', async () => {
    const { item } = await live.run('peek');
    expect(item.status, item.error).toBe('done');
    expect(JSON.parse(item.diagnostics.logs[0])).toEqual({ project: 'ENOENT', tests: 'ENOENT', app: true, write: expect.stringMatching(/^E(ROFS|ACCES|NOENT)$/), environment: false });
    expect(existsSync(path.join(repo, 'src', 'written-by-script'))).toBe(false);
  });
});

describe('a worker process that is killed', () => {
  /** Processes started by the process with this number. */
  const startedBy = (pid: number) => readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((d) => {
    try { return readFileSync(`/proc/${d}/environ`, 'latin1').split('\0').some((v) => v.startsWith(`VR_OWNER=${pid}:`)); } catch { return false; }
  });

  it.skipIf(process.platform !== 'linux')('leaves no browser behind, and another worker finishes its scenario', async () => {
    const { config, db } = live;
    // The one of this test pauses, so that the separate process gets the work.
    await db.query(`UPDATE projects SET settings = settings || '{"maxParallel": 1}' WHERE id = $1`, [live.projectId]);
    const logs: string[] = [];
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(repo, 'src', 'server', 'worker.ts')], {
      cwd: repo, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, DATABASE_URL: live.url, DATA_DIR: config.dataDir, SCRIPTS_DIR: config.scriptsDir, BROWSER_KEY: 'live', WORKER_CONCURRENCY: '4', SECRET_KEY: 'faults-secret-key-123' },
    });
    child.stdout.on('data', (c) => logs.push(String(c)));
    child.stderr.on('data', (c) => logs.push(String(c)));
    await live.pause();
    try {
      await until(() => logs.join('').includes('worker ready')).catch((e) => { throw new Error(`${e.message}: ${logs.join('')}`); });
      const done = live.run('long');
      await until(async () => (await db.query(`SELECT 1 FROM run_items WHERE status = 'running' AND current_step = 'started'`)).rowCount === 1);
      const item = (await db.query(`SELECT id, worker_id FROM run_items WHERE status = 'running'`)).rows[0];
      expect(startedBy(child.pid!).length).toBeGreaterThan(1);
      child.kill('SIGKILL');
      await until(() => child.signalCode !== null);
      // Inside a sandbox they end with it; otherwise the next worker that starts ends them.
      if (!bubblewrapWorks().ok) reapOrphans();
      await until(() => startedBy(child.pid!).length === 0, 10_000);
      await db.query(`UPDATE run_items SET heartbeat_at = now() - interval '5 minutes' WHERE id = $1`, [item.id]);
      const next = new JobWorker({ db, store: live.store, config, log: (m) => logs.push(m) });
      await next.start();
      try {
        const { item: after, captures } = await done;
        expect(after).toMatchObject({ status: 'done', attempts: 2 });
        expect(captures).toHaveLength(1);
      } finally { await next.stop(); }
      expect(await recoverOrphans({ db, config }, 60_000)).toBe(0);
    } finally {
      child.kill('SIGKILL');
      await live.resume();
      await db.query(`UPDATE projects SET settings = settings - 'maxParallel' WHERE id = $1`, [live.projectId]);
    }
  });

  it('is stopped by SIGTERM without losing its work', async () => {
    await live.pause();
    const w = new JobWorker({ db: live.db, store: live.store, config: { ...live.config, shutdownGraceMs: 0 }, log: () => undefined });
    await w.start();
    const done = live.run('long');
    await until(async () => (await live.db.query(`SELECT 1 FROM run_items WHERE status = 'running' AND current_step = 'started'`)).rowCount === 1);
    await w.stop(0);
    expect((await live.db.query(`SELECT 1 FROM workers WHERE stopped_at IS NOT NULL`)).rowCount).toBeGreaterThan(0);
    await live.resume();
    expect((await done).item).toMatchObject({ status: 'done', attempts: 1 });
  });
});

describe('a reference image that is damaged', () => {
  it('fails the scenario instead of looking like a new page, and is found by the check', async () => {
    const first = await live.run('home');
    const [c] = first.captures;
    const post = (url: string, payload: unknown) => live.app.inject({ method: 'POST', url, payload: payload as object });
    if (c.status !== 'passed') expect((await post('/api/promotions', { items: [{ captureId: c.id, expectedRevision: c.reference_revision }] })).statusCode).toBe(200);
    const head = (await live.db.query(`SELECT h.* FROM reference_heads h JOIN capture_definitions d ON d.id = h.capture_definition_id WHERE d.scenario_id = $1`, [live.scenarios.home])).rows[0];
    const file = live.store.pathFor(head.current_sha256);
    const good = await readFile(file);
    await writeFile(file, Buffer.concat([good, Buffer.from('damage')]), { mode: 0o600 });
    expect((await post('/api/maintenance/integrity', {})).json()).toMatchObject({ broken: [{ key: 'home', problem: expect.any(String) }] });
    const { item, captures } = await live.run('home');
    expect(item).toMatchObject({ status: 'infra_failure', error: expect.stringContaining('reference image of "home"') });
    expect(captures).toEqual([]);
    await writeFile(file, good);
    expect((await post('/api/maintenance/integrity', {})).json().broken).toEqual([]);
    expect((await live.run('home')).captures[0].status).toBe('passed');
  });
});
