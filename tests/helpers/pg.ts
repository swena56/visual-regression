import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { createPool, migrate, type Db } from '../../src/server/db/index.js';

export interface TestDatabase {
  db: Db;
  url: string;
  stop(): Promise<void>;
}

/** Asks the OS for a free TCP port on 127.0.0.1. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Starts a throwaway PostgreSQL server (embedded binaries, no Docker required), creates a fresh
 * database, and applies every migration. Used by the DB-backed tests.
 *
 * The port comes from the OS, so it is free at the time it is chosen; if PostgreSQL still fails to
 * start (another process took the port in between, or Windows was slow to release a data dir), the
 * start is retried with a new port and directory. PostgreSQL's own error output is kept and attached
 * to the thrown error, instead of surfacing as an opaque "Unknown Error".
 */
export async function startTestDatabase(): Promise<TestDatabase> {
  const attempts = 3;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vr-pg-'));
    const port = await freePort();
    const errors: string[] = [];
    const pg = new EmbeddedPostgres({
      databaseDir: path.join(dir, 'data'),
      user: 'vr',
      password: 'vr',
      port,
      persistent: false,
      onLog: () => undefined,
      onError: (message: unknown) => {
        const text = message instanceof Error ? message.message : String(message ?? '');
        if (text.trim()) errors.push(text.trim());
      },
    });
    try {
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
          await rm(dir, { recursive: true, force: true }).catch(() => undefined);
        },
      };
    } catch (err) {
      const detail = errors.slice(-10).join('\n');
      lastError = new Error(
        `embedded PostgreSQL failed to start (attempt ${attempt}/${attempts}, port ${port}): ` +
          `${err instanceof Error ? err.message : String(err)}${detail ? `\n--- postgres output ---\n${detail}` : ''}`,
      );
      await pg.stop().catch(() => undefined);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  throw lastError;
}
