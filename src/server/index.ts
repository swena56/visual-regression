import { config } from './config.js';
import { createPool, migrate } from './db/index.js';
import { ArtifactStore } from './storage/artifacts.js';
import { buildApp } from './app.js';
import { JobWorker } from './jobs/worker.js';
import { mkdir } from 'node:fs/promises';
import { RecorderManager } from './recorder/session.js';
import { startScheduler } from './services/schedules.js';

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

async function main(): Promise<void> {
  await mkdir(config.scriptsDir, { recursive: true });
  const db = createPool(config.databaseUrl);
  const applied = await migrate(db);
  if (applied.length) log(`applied migrations: ${applied.join(', ')}`);

  const store = new ArtifactStore(config.dataDir);
  await store.init();

  const recorder = new RecorderManager(Number(process.env.RECORDER_MAX_SESSIONS ?? 2));
  const app = await buildApp({ db, store, config, recorder }, { logger: false });
  const worker = new JobWorker({ db, store, config, log });
  if (config.workerEnabled) await worker.start();
  const stopScheduler = config.workerEnabled ? startScheduler(db, { browserKey: config.browserKey, log }) : () => undefined;

  await app.listen({ host: config.host, port: config.port });
  log(`visual regression API listening on http://${config.host}:${config.port} (worker ${config.workerEnabled ? 'on' : 'off'})`);

  const shutdown = async () => {
    log('shutting down: stopping new claims');
    await app.close();
    stopScheduler();
    await recorder.closeAll();
    await worker.stop();
    await db.end();
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
