import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Db } from '../src/server/db/index.js';

// The item stays "running" long enough for the 500 ms cancel check to fire a few times.
vi.mock('../src/server/jobs/executor.js', () => ({
  InfraError: class extends Error {},
  ScriptError: class extends Error {},
  TimeoutError: class extends Error {},
  executeRunItem: () => new Promise((r) => setTimeout(() => r({ captures: 0, diagnostics: {} }), 1300)),
}));
const { JobWorker } = await import('../src/server/jobs/worker.js');

const unhandled: unknown[] = [];
const onUnhandled = (e: unknown) => unhandled.push(e);
afterEach(() => { process.off('unhandledRejection', onUnhandled); });

describe('worker when the database drops out during a run', () => {
  it('logs the failed cancel check instead of leaving an unhandled rejection, and finishes the item', async () => {
    process.on('unhandledRejection', onUnhandled);
    let claimed = false;
    const outcomes: unknown[] = [];
    const db = {
      connect: async () => ({ query: db.query, release: () => undefined }),
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('UPDATE run_items SET status = $3')) outcomes.push(params[2]);
        if (sql.includes('SELECT cancel_requested')) throw new Error('connection refused');
        if (sql.includes('SKIP LOCKED') && !claimed) {
          claimed = true;
          return { rows: [{ id: 'i1', run_id: 'r1', scenario_id: 's1', viewport: 'desktop', browser_key: 'b', lease_id: 'l1', attempts: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      },
    };
    const logs: string[] = [];
    const worker = new JobWorker({
      db: db as unknown as Db, store: {} as never, log: (m) => logs.push(m),
      config: { workerConcurrency: 1, orphanTimeoutMs: 60_000, maxItemAttempts: 2 } as never,
    });
    await worker.start();
    await new Promise((r) => setTimeout(r, 1600));
    await worker.stop();

    expect(unhandled).toEqual([]);
    expect(logs.some((l) => l.includes('cancel check failed') && l.includes('connection refused'))).toBe(true);
    expect(outcomes).toEqual(['done']);
  });
});
