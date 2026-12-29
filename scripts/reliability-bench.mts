// Measures how scenario runs behave when things go wrong, how repeatable screenshots are, and what a run costs.
//
//   npx tsx scripts/reliability-bench.mts [folder of the version to measure] [part]
//
// Uses only what version 1.0 has too, so the same script can measure an older checkout next to this one:
//   git archive <commit> | tar x -C /tmp/old && ln -s "$PWD/node_modules" /tmp/old/node_modules
// Parts: faults, recovery, repeat, cost, spaced (like cost, with a pause before each run), slots (one run of eight scenarios, with
// WORKER_CONCURRENCY at once). Each takes about a minute. Run them one at a time on an idle machine.
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(process.argv[2] ?? '.');
const part = process.argv[3] ?? 'cost';
const from = (p: string) => import(pathToFileURL(path.join(root, p)).href);
const [{ startTestDatabase }, { JobWorker, claimItem, recoverOrphans }, { createRun, cancelRun }, { withDefaults }, { ArtifactStore }, { config: base }, { runVerdict }] = await Promise.all([
  from('tests/helpers/pg.ts'), from('src/server/jobs/worker.ts'), from('src/server/services/runs.ts'), from('src/server/routes/schemas.ts'),
  from('src/server/storage/artifacts.ts'), from('src/server/config.ts'), from('src/server/services/verdict.ts')]);

const PAGES: Record<string, string> = {
  '/': '<body style="margin:0;font-family:sans-serif"><h1>Shop</h1><p>Forty red shoes and one blue hat.</p><div style="width:300px;height:80px;background:teal"></div></body>',
  '/animated': `<body style="margin:0"><div id="b" style="width:50px;height:50px;background:blue"></div><script>b.animate([{ transform: 'none' }, { transform: 'translateX(200px)' }], { duration: 700, iterations: Infinity })</script></body>`,
  '/svg': '<body style="margin:0"><svg width="300" height="60"><circle r="20" cy="30" cx="20"><animate attributeName="cx" from="20" to="280" dur="0.9s" repeatCount="indefinite"/></circle></svg></body>',
};
let crashes = 0;
const site = createServer((req, res) => {
  if (req.url === '/crash') { res.end(crashes++ === 0 ? 'yes' : 'no'); return; }
  res.setHeader('content-type', 'text/html');
  res.end(PAGES[req.url ?? '/'] ?? '');
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
const baseUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
const t = await startTestDatabase();
const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-measure-'));
const config = { ...base, dataDir, scriptsDir: path.join(dataDir, 'scripts'), browserKey: 'bench', workerConcurrency: part === 'slots' ? base.workerConcurrency : 1 };
await mkdir(config.scriptsDir, { recursive: true });
const store = new ArtifactStore(dataDir);
await store.init();
const logs: string[] = [];
const settings = { environments: { test: { baseUrl } }, viewports: { small: { width: 400, height: 300 } }, scriptTimeoutMs: 5000, stability: { frames: 2, settleMs: 100, maxAttempts: 2 } };
const projectId = (await t.db.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id', ['Bench', settings])).rows[0].id;
const SCRIPTS: Record<string, string> = {
  plain: `await page.goto(baseUrl); await capture('x');`,
  crashOnce: `await page.goto(baseUrl); const r = await fetch(baseUrl + '/crash'); if (await r.text() === 'yes') { page.browser().process().kill('SIGKILL'); await page.evaluate(() => 1); } await capture('x');`,
  hang: `await page.goto(baseUrl); await new Promise(() => {});`,
  freeze: `await page.goto(baseUrl); for (;;) {}`,
  exits: `await page.goto(baseUrl); process.exit(0);`,
  animated: `await page.goto(baseUrl + '/animated'); await capture('x');`,
  svg: `await page.goto(baseUrl + '/svg'); await capture('x');`,
  ...(part === 'slots' ? Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`slot${i}`, `await page.goto(baseUrl); await capture('x');`])) : {}),
};
const ids: Record<string, string> = {};
for (const [name, body] of Object.entries(SCRIPTS)) {
  await writeFile(path.join(config.scriptsDir, `${name}.mjs`), `import { defineScenario } from '@visual-regression/sdk';\nexport default defineScenario({ name: '${name}', run: async ({ page, capture, baseUrl }) => {\n${body}\n} });\n`);
  ids[name] = (await t.db.query(`INSERT INTO scenarios (project_id, name, script_path, viewports) VALUES ($1, $2, $3, '{small}') RETURNING id`, [projectId, name, `${name}.mjs`])).rows[0].id;
}
/** The database, out of reach for the worker while `down`. */
let down = false;
const db = new Proxy(t.db, {
  get: (target, key) => (key === 'query' || key === 'connect' ? (...a: unknown[]) => (down ? Promise.reject(new Error('connection refused')) : target[key](...a)) : Reflect.get(target, key)),
});
const worker = new JobWorker({ db, store, config, log: (m: string) => logs.push(m) });
await worker.start();
const start = (name: string, more = {}) => createRun(t.db, { projectId, settings: withDefaults(settings), environment: 'test', scenarioIds: [ids[name]], priority: 0, requestedBy: 'bench', browserKey: 'bench', ...more });
async function run(name: string) {
  const { id } = await start(name);
  const end = Date.now() + 40_000;
  for (;;) {
    const s = (await t.db.query('SELECT status FROM runs WHERE id = $1', [id])).rows[0].status;
    if (s === 'completed' || s === 'cancelled') break;
    if (Date.now() > end) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const item = (await t.db.query('SELECT *, extract(epoch FROM finished_at - started_at)::float8 AS seconds FROM run_items WHERE run_id = $1', [id])).rows[0];
  const captures = (await t.db.query('SELECT status, current_sha256 FROM captures WHERE run_id = $1', [id])).rows;
  const files = await t.db.query('SELECT kind FROM run_artifacts WHERE item_id = $1', [item.id]).then((r: { rows: { kind: string }[] }) => r.rows.map((x) => x.kind), () => [] as string[]);
  return { id, item, captures, files };
}

/** CPU time in ms and proportional memory in MB of everything this process started, read from outside so both versions are measured alike. */
function tree(): { cpu: number; mb: number } {
  const out = { cpu: 0, mb: 0 };
  const procs = new Map<number, { ppid: number; cpu: number; name: string }>();
  for (const d of dirs) {
    try {
      const s = readFileSync(`/proc/${d}/stat`, 'latin1');
      const f = s.slice(s.lastIndexOf(')') + 2).split(' ');
      procs.set(Number(d), { ppid: Number(f[1]), cpu: (Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14])) * 10, name: s.slice(s.indexOf('(') + 1, s.lastIndexOf(')')) });
    } catch { /* ended */ }
  }
  const mine = (pid: number): boolean => { const p = procs.get(pid); return !!p && (p.ppid === process.pid || mine(p.ppid)); };
  for (const [pid, p] of procs) {
    if (!mine(pid) || p.name.startsWith('postgres')) continue;
    out.cpu += p.cpu;
    try { out.mb += Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'latin1'))?.[1] ?? 0) / 1024; } catch { /* ended */ }
  }
  return out;
}
let dirs: string[] = [];

const mid = (a: number[]) => Number([...a].sort((x, y) => x - y)[Math.floor(a.length / 2)].toFixed(2));
const out: Record<string, unknown> = { version: JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8')).version, part };
if (part === 'faults') {
  for (const name of ['crashOnce', 'hang', 'freeze', 'exits']) {
    const r = await run(name);
    const d = r.item.diagnostics ?? {};
    out[name] = {
      status: r.item.status, error: r.item.error, attempts: r.item.attempts, verdict: (await runVerdict(t.db, r.id))?.verdict,
      evidence: [r.item.failure_sha256 && 'screenshot', d.events?.length && 'timeline', d.console?.length !== undefined && 'console', d.network?.length && 'requests', d.environment && 'environment', d.phases && 'phase times', r.item.resources && 'resources', ...new Set(r.files)].filter(Boolean),
    };
  }
} else if (part === 'recovery') {
  const itemOf = async (id: string) => (await t.db.query('SELECT status, error, attempts FROM run_items WHERE run_id = $1', [id])).rows[0];
  const lose = async (id: string) => { await t.db.query(`UPDATE run_items SET heartbeat_at = now() - interval '5 minutes' WHERE run_id = $1 AND status = 'running'`, [id]); await recoverOrphans({ db: t.db, config }, 60_000); };
  // The database is away for four seconds, just when the result is known.
  const { id } = await start('hang');
  while ((await itemOf(id)).status !== 'running') await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 5000));
  down = true;
  await new Promise((r) => setTimeout(r, 4000));
  down = false;
  await new Promise((r) => setTimeout(r, 12_000));
  out.resultDuringOutage = { ...(await itemOf(id)), saved: (await itemOf(id)).status !== 'running' };
  await lose(id);
  out.afterLeaseRanOut = await itemOf(id);
  await worker.stop();
  // The same request twice, as after a lost answer.
  const twice = [await start('plain', { idempotencyKey: 'bench-key-1' }), await start('plain', { idempotencyKey: 'bench-key-1' })];
  out.runsFromOneRequestSentTwice = new Set(twice.map((x) => x.id)).size;
  await t.db.query('DELETE FROM runs');
  // Cancelled while its worker is already gone.
  const c = await start('plain');
  const item = (await claimItem(t.db, 'gone'))!;
  const def = (await t.db.query(`INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, 'k') RETURNING id`, [ids.plain])).rows[0].id;
  await t.db.query(`INSERT INTO captures (run_id, run_item_id, capture_definition_id, viewport, browser_key, status, stability) VALUES ($1, $2, $3, 'small', 'bench', 'unstable', '{}')`, [c.id, item.id, def]);
  await cancelRun(t.db, c.id, 'bench');
  await lose(c.id);
  out.cancelledWithLostWorker = await itemOf(c.id);
} else if (part === 'repeat') {
  for (const name of ['plain', 'animated', 'svg']) {
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await run(name));
    const caps = results.flatMap((r) => r.captures);
    out[name] = { runs: 5, stable: caps.filter((c) => c.status !== 'unstable').length, differentImages: new Set(caps.filter((c) => c.status !== 'unstable').map((c) => c.current_sha256)).size, errors: [...new Set(results.map((r) => r.item.error).filter(Boolean))] };
  }
} else if (part === 'slots') {
  const began = Date.now();
  const { id } = await start('slot0', { scenarioIds: Object.keys(ids).filter((n) => n.startsWith('slot')).map((n) => ids[n]) });
  while ((await t.db.query('SELECT status FROM runs WHERE id = $1', [id])).rows[0].status !== 'completed' && Date.now() - began < 180_000) await new Promise((r) => setTimeout(r, 50));
  const items = (await t.db.query(`SELECT status, diagnostics, extract(epoch FROM finished_at - started_at)::float8 AS seconds FROM run_items WHERE run_id = $1 ORDER BY started_at`, [id])).rows;
  Object.assign(out, {
    slots: config.workerConcurrency, processors: os.availableParallelism(), seconds: Number(((Date.now() - began) / 1000).toFixed(1)), done: items.filter((i: { status: string }) => i.status === 'done').length,
    medianSeconds: mid(items.map((i: { seconds: number }) => i.seconds)), preparingSeconds: items.map((i: { diagnostics: { phases?: { preparing?: number } } }) => Number(((i.diagnostics?.phases?.preparing ?? 0) / 1000).toFixed(1))),
    start: items.map((i: { diagnostics: { start?: object } }) => i.diagnostics?.start),
  });
} else {
  await run('plain');
  const seconds: number[] = [], cpu: number[] = [], mb: number[] = [];
  for (let i = 0; i < 8; i++) {
    let peak = 0, last = 0;
    if (part === 'spaced') await new Promise((r) => setTimeout(r, 4000));
    // Often enough to see the end of a process that lives a few seconds.
    let on = true;
    const sampling = (async () => { while (on) { dirs = (await readdir('/proc')).filter((x) => /^\d+$/.test(x)); const s = tree(); peak = Math.max(peak, s.mb); last = Math.max(last, s.cpu); await new Promise((r) => setTimeout(r, 200)); } })();
    const r = await run('plain');
    on = false;
    await sampling;
    seconds.push(r.item.seconds); cpu.push(last / 1000); mb.push(peak);
  }
  Object.assign(out, { runs: 8, medianSeconds: mid(seconds), slowest: Number(Math.max(...seconds).toFixed(2)), medianCpuSeconds: mid(cpu), medianPeakMb: Math.round(mid(mb)) });
}
console.log(JSON.stringify(out, null, 1));
await worker.stop();
await t.stop();
site.close();
await rm(dataDir, { recursive: true, force: true });
process.exit(0);
