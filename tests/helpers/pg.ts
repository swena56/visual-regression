import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { createPool, migrate, type Db } from '../../src/server/db/index.js';

export interface TestDatabase {
  db: Db;
  url: string;
  stop(): Promise<void>;
}

/**
 * Starts a throwaway PostgreSQL server (embedded binaries, no Docker required), creates a fresh
 * database, and applies every migration. Used by the DB-backed tests.
 */
export async function startTestDatabase(): Promise<TestDatabase> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vr-pg-'));
  const port = 54_000 + Math.floor(Math.random() * 5000);
  const pg = new EmbeddedPostgres({
    databaseDir: path.join(dir, 'data'),
    user: 'vr',
    password: 'vr',
    port,
    persistent: false,
    onLog: () => undefined,
    onError: () => undefined,
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase('vr_test');
  const url = `postgres://vr:vr@127.0.0.1:${port}/vr_test`;
  const db = createPool(url);
  await migrate(db);
  return {
    db,
    url,
    async stop() {
      await db.end();
      await pg.stop();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
