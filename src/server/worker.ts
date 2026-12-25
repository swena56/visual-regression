// A worker without a web server: takes scenario runs from the same database and writes to the same DATA_DIR as the server.
// Start it with `npm run worker`, and the server with WORKER_ENABLED=false. See docs/EXECUTION.md.
import { utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startBackground } from './background.js';
import { config } from './config.js';
import { createPool, migrationsPending } from './db/index.js';
import { ArtifactStore } from './storage/artifacts.js';

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);
/** Touched while the database answers, for a container's health check. */
const ALIVE = path.join(os.tmpdir(), 'vr-worker-alive');

async function main(): Promise<void> {
  const db = createPool(config.databaseUrl);
  // The server migrates. Two processes doing so at once would get in each other's way.
  for (let i = 0; await migrationsPending(db).catch((err: Error) => { log(`database: ${err.message}`); return true; }); i++) {
    if (i === 0) log('waiting for the server to bring the database up to date');
    await new Promise((r) => setTimeout(r, 2000));
  }
  const store = new ArtifactStore(config.dataDir);
  await store.init();
  const stop = await startBackground({ db, store, config, log }).catch(async (err: Error) => {
    // Nobody reads the log of a container that is not known to have failed, so people see it on the Monitor page too.
    if (err.message.startsWith('refusing')) await db.query(
      `INSERT INTO workers (id, host, pid, slots, sandbox, stopped_at, problem) VALUES ($1, $2, $3, 0, 'none', now(), $4)
         ON CONFLICT (id) DO UPDATE SET heartbeat_at = now(), stopped_at = now(), problem = $4`, [`${os.hostname().slice(0, 40)}-refused`, os.hostname(), process.pid, err.message]).catch(() => undefined);
    throw err;
  });
  log(`worker ready, ${config.workerConcurrency} scenario run(s) at a time`);
  await writeFile(ALIVE, '');
  const alive = setInterval(() => { db.query('SELECT 1').then(() => utimes(ALIVE, new Date(), new Date())).catch(() => undefined); }, 10_000);
  const onSignal = () => {
    log('stopping');
    clearInterval(alive);
    stop().then(() => Promise.race([db.end(), new Promise((r) => setTimeout(r, 1000))])).then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
}

main().catch((err) => {
  console.error((err as Error).message.startsWith('refusing') ? (err as Error).message : err);
  process.exit(1);
});
