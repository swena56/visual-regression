import type { Config } from './config.js';
import type { Db } from './db/index.js';
import { JobWorker } from './jobs/worker.js';
import { startMaintenance } from './services/maintenance.js';
import { startScheduler } from './services/schedules.js';
import type { ArtifactStore } from './storage/artifacts.js';

/** Everything that happens without a request: scenario runs, schedules, clean-up, messages. In the server or on its own (worker.ts). */
export async function startBackground(deps: { db: Db; store: ArtifactStore; config: Config; log: (m: string) => void }): Promise<() => Promise<void>> {
  const worker = new JobWorker(deps);
  await worker.start();
  const stopScheduler = startScheduler(deps.db, { browserKey: deps.config.browserKey, log: deps.log });
  const stopMaintenance = startMaintenance(deps);
  return async () => {
    stopScheduler();
    await worker.stop();
    // A backup can take longer than the stop timeout; an unfinished one is discarded at the next start.
    await Promise.race([stopMaintenance(), new Promise((r) => setTimeout(r, 2000))]);
  };
}
