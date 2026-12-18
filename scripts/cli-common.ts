import { config } from '../src/server/config.js';
import { createPool, migrate } from '../src/server/db/index.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';

/** Opens the database and artifact store the same way the server does, for command-line tools. */
export async function openCli() {
  const db = createPool(config.databaseUrl);
  await migrate(db);
  const store = new ArtifactStore(config.dataDir);
  await store.init();
  return { db, store, config, close: () => db.end() };
}
