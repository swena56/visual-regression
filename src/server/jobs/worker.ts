import { randomUUID } from 'node:crypto';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { executeRunItem, InfraError, ScriptError, type RunItemRow } from './executor.js';

export interface WorkerDeps {
  db: Db;
  store: ArtifactStore;
  config: Config;
  log: (msg: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Queue semantics on PostgreSQL (run_items is the queue):
 *  - Claim with FOR UPDATE SKIP LOCKED, ordered by priority then age.
 *  - The claimant heartbeats every 5s; items whose heartbeat is stale are recovered.
 *  - Cancellation is observed through runs.cancel_requested and aborts the browser process.
 *  - Retries only happen when an attempt produced no captures, so a retry never replaces a
 *    visual result that was already recorded.
 */
export class JobWorker {
  private running = false;
  private loops: Promise<void>[] = [];
  private sweeper?: NodeJS.Timeout;

  constructor(private readonly deps: WorkerDeps, private readonly name = `worker-${randomUUID().slice(0, 8)}`) {}

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    // A freshly started process cannot own any running item, so everything "running" is an orphan.
    const recovered = await recoverOrphans(this.deps, 0);
    if (recovered) this.deps.log(`recovered ${recovered} orphaned run item(s)`);
    for (let i = 0; i < this.deps.config.workerConcurrency; i++) {
      this.loops.push(this.loop(`${this.name}-${i + 1}`));
    }
    this.sweeper = setInterval(() => {
      recoverOrphans(this.deps, this.deps.config.orphanTimeoutMs).catch((e) => this.deps.log(`orphan sweep failed: ${e}`));
    }, 15_000);
  }

  async stop(): Promise<void> {
    this.running = false;
    clearInterval(this.sweeper);
    await Promise.all(this.loops);
    this.loops = [];
  }

  private async loop(workerId: string): Promise<void> {
    while (this.running) {
      try {
        const item = await claimItem(this.deps.db, workerId);
        if (!item) {
          await sleep(700);
          continue;
        }
        await this.process(item, workerId);
      } catch (err) {
        this.deps.log(`[${workerId}] loop error: ${(err as Error).message}`);
        await sleep(2000);
      }
    }
  }

  private async process(item: RunItemRow & { attempts: number }, workerId: string): Promise<void> {
    const { db, store, config } = this.deps;
    const ac = new AbortController();
    // A database error here must not escape: an unhandled rejection would end the server. The next tick checks again.
    const watcher = setInterval(() => {
      db.query<{ cancel_requested: boolean }>('SELECT cancel_requested FROM runs WHERE id = $1', [item.run_id])
        .then((r) => { if (r.rows[0]?.cancel_requested) ac.abort(); })
        .catch((err) => this.deps.log(`[${workerId}] cancel check failed: ${(err as Error).message}`));
    }, 500);
    const heartbeat = () => {
      db.query('UPDATE run_items SET heartbeat_at = now() WHERE id = $1 AND worker_id = $2', [item.id, workerId]).catch(() => undefined);
    };
    this.deps.log(`[${workerId}] start ${item.id} (${item.viewport}, attempt ${item.attempts})`);
    try {
      const result = await executeRunItem({ db, store, config, log: this.deps.log }, item, ac.signal, heartbeat);
      await db.query(
        `UPDATE run_items SET status = 'done', finished_at = now(), heartbeat_at = NULL, worker_id = NULL,
                diagnostics = $2 WHERE id = $1`,
        [item.id, JSON.stringify(result.diagnostics)],
      );
    } catch (err) {
      await this.recordFailure(item, ac.signal.aborted, err);
    } finally {
      clearInterval(watcher);
      await finalizeRunIfDone(db, item.run_id);
    }
  }

  private async recordFailure(item: RunItemRow & { attempts: number }, cancelled: boolean, err: unknown): Promise<void> {
    const { db, config } = this.deps;
    const message = (err as Error)?.message ?? String(err);
    if (cancelled) {
      await db.query(
        `UPDATE run_items SET status = 'cancelled', error = 'cancelled by user', finished_at = now(),
                heartbeat_at = NULL, worker_id = NULL WHERE id = $1`,
        [item.id],
      );
      return;
    }
    if (err instanceof ScriptError) {
      await db.query(
        `UPDATE run_items SET status = 'script_failure', error = $2, finished_at = now(),
                heartbeat_at = NULL, worker_id = NULL WHERE id = $1`,
        [item.id, message],
      );
      return;
    }
    // Infrastructure failure: retry only if no capture was recorded in the failed attempt.
    const captured = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM captures WHERE run_item_id = $1', [item.id]);
    const hadCaptures = Number(captured.rows[0].n) > 0;
    const canRetry = !hadCaptures && item.attempts < config.maxItemAttempts && !(err instanceof InfraError && /cancel/.test(message));
    await db.query(
      `UPDATE run_items SET status = $2::text, error = $3, finished_at = CASE WHEN $2::text = 'queued' THEN NULL ELSE now() END,
              heartbeat_at = NULL, worker_id = NULL WHERE id = $1`,
      [item.id, canRetry ? 'queued' : 'infra_failure', message],
    );
    this.deps.log(`[${item.id}] infra failure (${canRetry ? 'requeued' : 'final'}): ${message}`);
  }
}

/** Atomically claims the next queued item of an active, non-cancelled run. */
export async function claimItem(db: Db, workerId: string): Promise<(RunItemRow & { attempts: number }) | null> {
  const res = await db.query<RunItemRow & { attempts: number }>(
    `WITH next AS (
       SELECT i.id FROM run_items i
         JOIN runs r ON r.id = i.run_id
        WHERE i.status = 'queued' AND NOT r.cancel_requested AND r.status IN ('queued', 'running')
        ORDER BY i.priority DESC, i.created_at, i.id
        LIMIT 1
        FOR UPDATE OF i SKIP LOCKED
     )
     UPDATE run_items i
        SET status = 'running', worker_id = $1, heartbeat_at = now(), started_at = now(),
            attempts = i.attempts + 1
       FROM next
      WHERE i.id = next.id
     RETURNING i.id, i.run_id, i.scenario_id, i.viewport, i.browser_key, i.attempts`,
    [workerId],
  );
  const item = res.rows[0];
  if (!item) return null;
  await db.query(
    `UPDATE runs SET status = 'running', started_at = COALESCE(started_at, now())
      WHERE id = $1 AND status = 'queued'`,
    [item.run_id],
  );
  return item;
}

/**
 * Recovers items whose claimant stopped heartbeating. Items with recorded captures are not
 * retried (their evidence stays and they are marked infra_failure); others are requeued while
 * attempts remain.
 */
export async function recoverOrphans({ db, config }: Pick<WorkerDeps, 'db' | 'config'>, olderThanMs: number): Promise<number> {
  const stale = `status = 'running' AND (heartbeat_at IS NULL OR heartbeat_at < now() - ($1::int * interval '1 millisecond'))`;
  const failed = await db.query(
    `UPDATE run_items SET status = 'infra_failure', error = 'orphaned: worker heartbeat lost',
            finished_at = now(), worker_id = NULL, heartbeat_at = NULL
      WHERE ${stale} AND (attempts >= $2 OR EXISTS (SELECT 1 FROM captures c WHERE c.run_item_id = run_items.id))`,
    [olderThanMs, config.maxItemAttempts],
  );
  const requeued = await db.query(
    `UPDATE run_items SET status = 'queued', error = 'orphaned: requeued', worker_id = NULL, heartbeat_at = NULL
      WHERE ${stale}`,
    [olderThanMs],
  );
  const runs = await db.query<{ run_id: string }>(
    `SELECT DISTINCT run_id FROM run_items WHERE status = 'infra_failure' AND finished_at > now() - interval '5 seconds'`,
  );
  for (const r of runs.rows) await finalizeRunIfDone(db, r.run_id);
  return (failed.rowCount ?? 0) + (requeued.rowCount ?? 0);
}

/** Marks a run finished once no item is queued or running. */
export async function finalizeRunIfDone(db: Db, runId: string): Promise<void> {
  await db.query(
    `UPDATE runs r
        SET status = CASE WHEN r.cancel_requested THEN 'cancelled' ELSE 'completed' END,
            finished_at = now()
      WHERE r.id = $1 AND r.status IN ('queued', 'running')
        AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = r.id AND i.status IN ('queued', 'running'))`,
    [runId],
  );
}
