import { randomUUID } from 'node:crypto';
import type { Config } from '../config.js';
import { withTx, type Db } from '../db/index.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { executeRunItem, ScriptError, type RunItemRow } from './executor.js';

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
 *  - Only the worker named in worker_id may finish an item. One that lost its claim stops and writes nothing.
 *  - Cancellation is observed through runs.cancel_requested and aborts the browser process.
 *  - Retries only happen when an attempt produced no captures, so a retry never replaces a
 *    visual result that was already recorded.
 */
export class JobWorker {
  private running = false;
  private loops: Promise<void>[] = [];
  private sweeper?: NodeJS.Timeout;
  /** Items in progress, so a stopping server can hand them back. */
  private active = new Set<AbortController>();

  constructor(private readonly deps: WorkerDeps, private readonly name = `worker-${randomUUID().slice(0, 8)}`) {}

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    // Another server may be working on the same queue, so only items without a recent heartbeat are orphans.
    const recovered = await recoverOrphans(this.deps, this.deps.config.orphanTimeoutMs);
    if (recovered) this.deps.log(`recovered ${recovered} orphaned run item(s)`);
    for (let i = 0; i < this.deps.config.workerConcurrency; i++) {
      this.loops.push(this.loop(`${this.name}-${i + 1}`));
    }
    this.sweeper = setInterval(() => {
      recoverOrphans(this.deps, this.deps.config.orphanTimeoutMs).catch((e) => this.deps.log(`orphan sweep failed: ${e}`));
    }, 15_000);
  }

  /** Stops claiming work. Items still running after the grace period go back to the queue. */
  async stop(graceMs = this.deps.config.shutdownGraceMs): Promise<void> {
    this.running = false;
    clearInterval(this.sweeper);
    const timer = setTimeout(() => { for (const ac of this.active) ac.abort('shutdown'); }, graceMs);
    await Promise.all(this.loops);
    clearTimeout(timer);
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
    this.active.add(ac);
    // A database error here must not escape: an unhandled rejection would end the server. The next tick checks again.
    const watcher = setInterval(() => {
      db.query<{ cancel_requested: boolean }>('SELECT cancel_requested FROM runs WHERE id = $1', [item.run_id])
        .then((r) => { if (r.rows[0]?.cancel_requested) ac.abort('cancelled'); })
        .catch((err) => this.deps.log(`[${workerId}] cancel check failed: ${(err as Error).message}`));
    }, 500);
    const heartbeat = setInterval(() => {
      db.query(`UPDATE run_items SET heartbeat_at = now() WHERE id = $1 AND worker_id = $2 AND status = 'running'`, [item.id, workerId])
        .then((r) => { if (r.rowCount === 0) ac.abort('lost'); })
        .catch(() => undefined);
    }, 5_000);
    this.deps.log(`[${workerId}] start ${item.id} (${item.viewport}, attempt ${item.attempts})`);
    try {
      const result = await executeRunItem({ db, store, config, log: this.deps.log }, { ...item, worker_id: workerId }, ac.signal);
      await this.finish(item, workerId, { status: 'done', error: null, diagnostics: result.diagnostics });
    } catch (err) {
      await this.recordFailure(item, workerId, ac.signal, err);
    } finally {
      clearInterval(watcher);
      clearInterval(heartbeat);
      this.active.delete(ac);
      await finalizeRunIfDone(db, item.run_id);
    }
  }

  /** Writes an item's outcome, unless another worker has taken it over since. */
  private async finish(item: RunItemRow, workerId: string, o: { status: string; error: string | null; diagnostics?: unknown }): Promise<void> {
    const r = await this.deps.db.query(
      `UPDATE run_items SET status = $3::text, error = $4, finished_at = CASE WHEN $3::text = 'queued' THEN NULL ELSE now() END,
              heartbeat_at = NULL, worker_id = NULL, diagnostics = COALESCE($5::jsonb, diagnostics)
        WHERE id = $1 AND worker_id = $2 AND status = 'running'`,
      [item.id, workerId, o.status, o.error, o.diagnostics ? JSON.stringify(o.diagnostics) : null],
    );
    if (r.rowCount === 0) this.deps.log(`[${workerId}] ${item.id} was taken over by another worker; its result here is dropped`);
  }

  private async recordFailure(item: RunItemRow & { attempts: number }, workerId: string, signal: AbortSignal, err: unknown): Promise<void> {
    const { db, config } = this.deps;
    const message = (err as Error)?.message ?? String(err);
    const diagnostics = (err as { diagnostics?: unknown })?.diagnostics;
    if (signal.reason === 'cancelled') return this.finish(item, workerId, { status: 'cancelled', error: 'cancelled by user' });
    if (signal.reason === 'lost') return;
    if (signal.reason === 'shutdown') return this.handBack(item, workerId);
    if (err instanceof ScriptError) return this.finish(item, workerId, { status: 'script_failure', error: message, diagnostics });
    // Infrastructure failure: retry only if no capture was recorded in the failed attempt.
    const captured = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM captures WHERE run_item_id = $1', [item.id]);
    const canRetry = Number(captured.rows[0].n) === 0 && item.attempts < config.maxItemAttempts;
    await this.finish(item, workerId, { status: canRetry ? 'queued' : 'infra_failure', error: message, diagnostics });
    this.deps.log(`[${item.id}] infra failure (${canRetry ? 'requeued' : 'final'}): ${message}`);
  }

  /** The server is stopping: the item starts over elsewhere, or here after the restart. It does not cost an attempt. */
  private async handBack(item: RunItemRow, workerId: string): Promise<void> {
    await withTx(this.deps.db, async (tx) => {
      const mine = await tx.query(`SELECT 1 FROM run_items WHERE id = $1 AND worker_id = $2 AND status = 'running' FOR UPDATE`, [item.id, workerId]);
      if (!mine.rowCount) return;
      // The repeat takes every capture again. Nothing can have been promoted from a run that is still going.
      await tx.query('DELETE FROM captures WHERE run_item_id = $1', [item.id]);
      await tx.query(
        `UPDATE run_items SET status = 'queued', error = NULL, worker_id = NULL, heartbeat_at = NULL, started_at = NULL, attempts = greatest(attempts - 1, 0)
          WHERE id = $1`, [item.id]);
    });
    this.deps.log(`[${workerId}] handed ${item.id} back to the queue`);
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
     RETURNING i.id, i.run_id, i.scenario_id, i.viewport, i.browser_key, i.worker_id, i.attempts`,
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
  // Items put back in the queue of a run that was cancelled meanwhile would never be claimed.
  await db.query(
    `UPDATE run_items i SET status = 'cancelled', error = 'cancelled by user', finished_at = now()
       FROM runs r WHERE r.id = i.run_id AND r.cancel_requested AND i.status = 'queued'`);
  // Also catches runs whose last worker could not reach the database to close them.
  await finalizeRunIfDone(db, null);
  return (failed.rowCount ?? 0) + (requeued.rowCount ?? 0);
}

/** Marks a run finished once no item is queued or running. Without an id, does so for every such run. */
export async function finalizeRunIfDone(db: Db, runId: string | null): Promise<void> {
  await db.query(
    `UPDATE runs r
        SET status = CASE WHEN r.cancel_requested THEN 'cancelled' ELSE 'completed' END,
            finished_at = now()
      WHERE ($1::uuid IS NULL OR r.id = $1) AND r.status IN ('queued', 'running')
        AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = r.id AND i.status IN ('queued', 'running'))`,
    [runId],
  );
}
