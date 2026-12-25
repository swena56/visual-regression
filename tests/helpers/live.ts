import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/server/app.js';
import { config as baseConfig, type Config } from '../../src/server/config.js';
import type { Db } from '../../src/server/db/index.js';
import { JobWorker } from '../../src/server/jobs/worker.js';
import { RecorderManager } from '../../src/server/recorder/session.js';
import { withDefaults } from '../../src/server/routes/schemas.js';
import { createRun } from '../../src/server/services/runs.js';
import { ArtifactStore } from '../../src/server/storage/artifacts.js';
import { startTestDatabase } from './pg.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

async function newestMtime(dir: string): Promise<number> {
  let newest = 0;
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    newest = Math.max(newest, e.isDirectory() ? await newestMtime(p) : (await stat(p)).mtimeMs);
  }
  return newest;
}

/** Rebuilds dist/client when it is missing or older than its source. */
export async function ensureClientBuilt(): Promise<void> {
  const built = await stat(path.join(repo, 'dist', 'client', 'index.html')).then((s) => s.mtimeMs, () => 0);
  if (built > Math.max(await newestMtime(path.join(repo, 'src', 'client')), await newestMtime(path.join(repo, 'src', 'shared')))) return;
  await new Promise<void>((resolve, reject) => {
    execFile(process.execPath, [path.join(repo, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], { cwd: repo, maxBuffer: 32 * 1024 * 1024 },
      (err, _out, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve()));
  });
}

export interface Live {
  db: Db; store: ArtifactStore; config: Config; app: FastifyInstance; projectId: string;
  scenarios: Record<string, string>;
  /** Runs one scenario to its end. */
  run(name: string): Promise<{ id: string; captures: any[]; item: any }>;
  /** The address of the database, for a process of its own. */
  url: string;
  /** Stops this process's worker and starts it again. */
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
}

/** A project with a site of its own, and the real worker, browser, database and API in this process. */
export async function startLive(opts: {
  site: (req: IncomingMessage, res: ServerResponse) => void; settings?: Record<string, unknown>; scripts: Record<string, string>;
}): Promise<Live> {
  const t = await startTestDatabase();
  const site: Server = createServer(opts.site);
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-live-'));
  const config: Config = { ...baseConfig, dataDir, scriptsDir: path.join(dataDir, 'scripts'), staticDir: path.join(repo, 'dist', 'client'), browserKey: 'live', workerConcurrency: 1 };
  await mkdir(config.scriptsDir, { recursive: true });
  const store = new ArtifactStore(dataDir);
  await store.init();
  const settings = {
    environments: { test: { baseUrl: `http://127.0.0.1:${(site.address() as AddressInfo).port}` } },
    viewports: { small: { width: 400, height: 300 } }, scriptTimeoutMs: 20_000, stability: { frames: 2, settleMs: 0, maxAttempts: 2 }, ...opts.settings,
  };
  const projectId = (await t.db.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id', ['Live', settings])).rows[0].id;
  const scenarios: Record<string, string> = {};
  for (const [name, content] of Object.entries(opts.scripts)) {
    await writeFile(path.join(config.scriptsDir, `${name}.mjs`), content);
    scenarios[name] = (await t.db.query(
      `INSERT INTO scenarios (project_id, name, script_path, viewports) VALUES ($1, $2, $3, '{small}') RETURNING id`, [projectId, name, `${name}.mjs`])).rows[0].id;
  }
  const app = await buildApp({ db: t.db, store, recorder: new RecorderManager(1), config });
  const logs: string[] = [];
  const newWorker = () => new JobWorker({ db: t.db, store, config, log: (m) => logs.push(m) });
  let worker = newWorker();
  await worker.start();
  return {
    db: t.db, store, config, app, projectId, scenarios, url: t.url,
    pause: () => worker.stop(),
    resume: async () => { worker = newWorker(); await worker.start(); },
    async run(name) {
      const { id } = await createRun(t.db, {
        projectId, settings: withDefaults((await t.db.query('SELECT settings FROM projects WHERE id = $1', [projectId])).rows[0].settings), environment: 'test', scenarioIds: [scenarios[name]], priority: 0, requestedBy: 'test', browserKey: 'live',
      });
      const end = Date.now() + 60_000;
      while ((await t.db.query('SELECT status FROM runs WHERE id = $1', [id])).rows[0].status !== 'completed') {
        if (Date.now() > end) throw new Error(`run did not finish:\n${logs.join('\n')}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      return {
        id, captures: (await t.db.query('SELECT * FROM captures WHERE run_id = $1', [id])).rows,
        item: (await t.db.query('SELECT * FROM run_items WHERE run_id = $1', [id])).rows[0],
      };
    },
    async stop() {
      await worker.stop();
      await app.close();
      await t.stop();
      site.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}
