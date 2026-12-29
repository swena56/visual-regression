import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { connectionProblem } from '../../shared/advice.js';
import type { ItemStatus } from '../../shared/execution.js';
import type { Config } from '../config.js';
import { withTx, type Db, type Tx } from '../db/index.js';
import { withDefaults } from '../routes/schemas.js';
import { appendEvents, lockRun, type NewEvent } from '../services/events.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { executeRunItem, ScriptError, TimeoutError, type RunItemRow } from './executor.js';
import { HostPool } from './hostPool.js';
import { reapOrphans, type Usage } from './processTree.js';
import { ProgressWriter } from './progress.js';
import { bubblewrapWorks, sandboxLevel, type SandboxLevel } from './sandbox.js';

export interface WorkerDeps {
  db: Db;
  store: ArtifactStore;
  config: Config;
  log: (msg: string) => void;
}
type Claimed = RunItemRow & { attempts: number };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const HEARTBEAT_MS = 5_000;
/** On top of a scenario's own time limit: starting, the last look at a failed page, and writing results. */
const LEASE_MARGIN_MS = 5 * 60_000;
/** Pause before a retry, doubled for each one after the first. */
const RETRY_DELAY_MS = 2_000;
/** A result is worth waiting for a database that is briefly away. After that the lease runs out and another worker decides. */
const SAVE_RETRIES_MS = [500, 1_500, 4_000, 8_000];

/**
 * Queue semantics on PostgreSQL (run_items is the queue). See docs/EXECUTION.md for the whole picture.
 *  - A claim gives the item a lease id. Every later write names it, so a claim that was lost can change nothing.
 *  - The claimant heartbeats every 5 s; items whose heartbeat is stale are recovered. A worker that cannot reach the
 *    database for as long stops its scenario by itself.
 *  - Heartbeats end when a claim is older than any scenario can take, so a worker that hangs loses the item too.
 *  - Cancellation is observed through runs.cancel_requested and aborts the browser process.
 *  - Retries only happen when an attempt produced no captures, so a retry never replaces a
 *    visual result that was already recorded.
 */
export class JobWorker {
  private running = false;
  private loops: Promise<void>[] = [];
  private timers: NodeJS.Timeout[] = [];
  /** Items in progress, so a stopping server can hand them back. */
  private active = new Set<AbortController>();
  readonly sandbox: SandboxLevel;
  private readonly hosts: HostPool;

  constructor(private readonly deps: WorkerDeps, private readonly name = `${os.hostname().slice(0, 40)}-${randomUUID().slice(0, 8)}`) {
    // Throws when a sandbox is required and there is none: such a server must not start.
    this.sandbox = sandboxLevel(deps.config.scriptSandbox);
    this.hosts = new HostPool(deps.config);
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const { db, config, log } = this.deps;
    const left = reapOrphans();
    if (left.processes || left.folders) log(`ended ${left.processes} process(es) and deleted ${left.folders} folder(s) left by a server that was killed`);
    if (this.sandbox === 'process' && config.scriptSandbox === 'auto') log(`warning: scenario scripts run without a sandbox and can read this server's files: ${bubblewrapWorks().why}`);
    await db.query(
      `INSERT INTO workers (id, host, pid, slots, sandbox) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO UPDATE SET heartbeat_at = now(), stopped_at = NULL`,
      [this.name, os.hostname(), process.pid, config.workerConcurrency, this.sandbox]);
    await db.query(`DELETE FROM workers WHERE heartbeat_at < now() - interval '7 days'`);
    // Another server may be working on the same queue, so only items without a recent heartbeat are orphans.
    const recovered = await recoverOrphans(this.deps, config.orphanTimeoutMs);
    if (recovered) log(`recovered ${recovered} orphaned run item(s)`);
    for (let i = 0; i < config.workerConcurrency; i++) {
      this.loops.push(this.loop(`${this.name}-${i + 1}`));
    }
    this.timers = [
      setInterval(() => {
        recoverOrphans(this.deps, config.orphanTimeoutMs).catch((e) => log(`orphan sweep failed: ${e}`));
      }, 15_000),
      setInterval(() => {
        db.query('UPDATE workers SET heartbeat_at = now() WHERE id = $1', [this.name]).catch(() => undefined);
      }, HEARTBEAT_MS),
    ];
  }

  /** Stops claiming work. Items still running after the grace period go back to the queue. */
  async stop(graceMs = this.deps.config.shutdownGraceMs): Promise<void> {
    this.running = false;
    this.timers.forEach(clearInterval);
    const timer = setTimeout(() => { for (const ac of this.active) ac.abort('shutdown'); }, graceMs);
    await Promise.all(this.loops);
    await this.hosts.close();
    clearTimeout(timer);
    this.loops = [];
    await this.deps.db.query('UPDATE workers SET stopped_at = now() WHERE id = $1', [this.name]).catch(() => undefined);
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

  private async process(item: Claimed, workerId: string): Promise<void> {
    const { db, store, config, log } = this.deps;
    const ac = new AbortController();
    this.active.add(ac);
    // A database error here must not escape: an unhandled rejection would end the server. The next tick checks again.
    const watcher = setInterval(() => {
      db.query<{ cancel_requested: boolean }>('SELECT cancel_requested FROM runs WHERE id = $1', [item.run_id])
        .then((r) => { if (r.rows[0]?.cancel_requested) ac.abort('cancelled'); })
        .catch((err) => log(`[${workerId}] cancel check failed: ${(err as Error).message}`));
    }, 500);
    const claimedAt = Date.now();
    let confirmedAt = claimedAt;
    const longest = await longestLease(db, item).catch(() => 900_000 + LEASE_MARGIN_MS);
    const heartbeat = setInterval(() => {
      if (Date.now() - claimedAt > longest) {
        clearInterval(heartbeat);
        log(`[${workerId}] ${item.id} takes longer than it possibly can; its lease is given up`);
        ac.abort('lost');
        return;
      }
      // Nobody can tell this worker that the item was given to another one, so after this long it has to assume it.
      if (Date.now() - confirmedAt > config.orphanTimeoutMs) ac.abort('lost');
      db.query(`UPDATE run_items SET heartbeat_at = now() WHERE id = $1 AND lease_id = $2 AND status = 'running'`, [item.id, item.lease_id])
        .then((r) => { if (r.rowCount === 0) ac.abort('lost'); else confirmedAt = Date.now(); })
        .catch(() => undefined);
    }, HEARTBEAT_MS);
    log(`[${workerId}] start ${item.id} (${item.viewport}, attempt ${item.attempts})`);
    const progress = new ProgressWriter(db, item, log);
    try {
      let result: Awaited<ReturnType<typeof executeRunItem>>;
      try {
        result = await executeRunItem({ db, store, config, log, hosts: this.hosts }, item, ac.signal, progress);
      } catch (err) {
        await progress.stop();
        await this.recordFailure(item, workerId, ac.signal, err);
        return;
      }
      await progress.stop();
      // Outside the block above: a result that cannot be saved is not a failed scenario.
      await this.finish(item, workerId, { status: 'done', error: null, diagnostics: result.diagnostics, usage: result.usage });
    } finally {
      clearInterval(watcher);
      clearInterval(heartbeat);
      this.active.delete(ac);
      await progress.stop();
      await finalizeRunIfDone(db, item.run_id);
    }
  }

  /** Writes an item's outcome, unless its lease has gone to someone else. Saving the same outcome twice changes nothing. */
  private async finish(
    item: Claimed, workerId: string, o: { status: ItemStatus; error: string | null; diagnostics?: unknown; usage?: Usage | null; retryInMs?: number },
  ): Promise<void> {
    const event: NewEvent = o.status === 'queued'
      ? { kind: 'retry', text: `attempt ${item.attempts} did not count: ${o.error}. Next attempt in ${Math.round((o.retryInMs ?? 0) / 1000)} s` }
      : { kind: 'state', text: o.error ? `${o.status}: ${o.error}` : o.status };
    const save = () => withTx(this.deps.db, async (tx) => {
      await lockRun(tx, item.run_id);
      const r = await tx.query(
        `UPDATE run_items SET status = $3::text, error = $4, finished_at = CASE WHEN $3::text = 'queued' THEN NULL ELSE now() END,
                heartbeat_at = NULL, worker_id = NULL, lease_id = NULL, phase = NULL, current_step = NULL, diagnostics = COALESCE($5::jsonb, diagnostics),
                resources = $6::jsonb, available_at = CASE WHEN $3::text = 'queued' THEN now() + $7::int * interval '1 millisecond' END
          WHERE id = $1 AND lease_id = $2 AND status = 'running'`,
        [item.id, item.lease_id, o.status, o.error, o.diagnostics ? JSON.stringify(o.diagnostics).replaceAll('\\u0000', '') : null, o.usage ? JSON.stringify(o.usage) : null, o.retryInMs ?? 0]);
      if (r.rowCount) await appendEvents(tx, item.run_id, { itemId: item.id, attempt: item.attempts, worker: workerId }, [event]);
      if (r.rowCount && o.status === 'script_failure') await stopUnreachable(tx, item.run_id, o.error);
      return r.rowCount;
    });
    for (let i = 0; ; i++) {
      try {
        if (!(await save())) this.deps.log(`[${workerId}] ${item.id} was taken over by another worker; its result here is dropped`);
        return;
      } catch (err) {
        if (i >= SAVE_RETRIES_MS.length || !this.running) throw err;
        this.deps.log(`[${workerId}] the result of ${item.id} could not be saved, trying again: ${(err as Error).message}`);
        await sleep(SAVE_RETRIES_MS[i]);
      }
    }
  }

  private async recordFailure(item: Claimed, workerId: string, signal: AbortSignal, err: unknown): Promise<void> {
    const { db, config } = this.deps;
    const message = (err as Error)?.message ?? String(err);
    const { diagnostics, usage } = (err ?? {}) as { diagnostics?: unknown; usage?: Usage | null };
    if (signal.reason === 'cancelled') return this.finish(item, workerId, { status: 'cancelled', error: 'cancelled by user', usage });
    if (signal.reason === 'lost') { this.deps.log(`[${workerId}] stopped ${item.id}, because its lease is gone`); return; }
    if (signal.reason === 'shutdown') return this.handBack(item, workerId);
    if (err instanceof TimeoutError) return this.finish(item, workerId, { status: 'timed_out', error: message, diagnostics, usage });
    if (err instanceof ScriptError) return this.finish(item, workerId, { status: 'script_failure', error: message, diagnostics, usage });
    // Infrastructure failure: retry only if no capture was recorded in the failed attempt.
    const captured = await db.query<{ n: string }>('SELECT count(*)::text AS n FROM captures WHERE run_item_id = $1', [item.id]);
    const canRetry = Number(captured.rows[0].n) === 0 && item.attempts < config.maxItemAttempts;
    await this.finish(item, workerId, { status: canRetry ? 'queued' : 'infra_failure', error: message, diagnostics, usage, retryInMs: RETRY_DELAY_MS * 2 ** (item.attempts - 1) });
    this.deps.log(`[${item.id}] infra failure (${canRetry ? 'requeued' : 'final'}): ${message}`);
  }

  /** The server is stopping: the item starts over elsewhere, or here after the restart. It does not cost an attempt. */
  private async handBack(item: Claimed, workerId: string): Promise<void> {
    await withTx(this.deps.db, async (tx) => {
      await lockRun(tx, item.run_id);
      const mine = await tx.query(`SELECT 1 FROM run_items WHERE id = $1 AND lease_id = $2 AND status = 'running' FOR UPDATE`, [item.id, item.lease_id]);
      if (!mine.rowCount) return;
      // The repeat takes every capture again. Nothing can have been promoted from a run that is still going.
      await tx.query('DELETE FROM captures WHERE run_item_id = $1', [item.id]);
      await tx.query('DELETE FROM run_artifacts WHERE item_id = $1', [item.id]);
      await tx.query(
        `UPDATE run_items SET status = 'queued', error = NULL, worker_id = NULL, lease_id = NULL, phase = NULL, current_step = NULL, heartbeat_at = NULL, started_at = NULL,
                attempts = greatest(attempts - 1, 0)
          WHERE id = $1`, [item.id]);
      await appendEvents(tx, item.run_id, { itemId: item.id, attempt: item.attempts, worker: workerId }, [{ kind: 'retry', text: 'the worker is stopping; the scenario starts over on the next free one' }]);
    });
    this.deps.log(`[${workerId}] handed ${item.id} back to the queue`);
  }
}

/** So many scenario runs must fail to reach the site before the rest is not tried. */
const UNREACHABLE_AFTER = 2;

/**
 * Ends a run whose site cannot be reached, instead of finding that out once per scenario. Only when nothing in the run has
 * worked, and only for the run's own address: another site that is down may matter to one page only. What was not tried fails
 * with the same error, so the run fails, and "Retry failed" repeats all of it. Needs the run's lock.
 */
export async function stopUnreachable(tx: Tx, runId: string, error: string | null): Promise<number> {
  const problem = connectionProblem(error);
  if (!problem) return 0;
  const run = (await tx.query<{ base_url: string }>('SELECT base_url FROM runs WHERE id = $1', [runId])).rows[0];
  const sameSite = (url: string) => URL.canParse(url) && new URL(url).origin === new URL(run.base_url).origin;
  if (!sameSite(problem.url)) return 0;
  const items = (await tx.query<{ status: string; error: string | null; captured: boolean }>(
    `SELECT i.status, i.error, EXISTS (SELECT 1 FROM captures c WHERE c.run_item_id = i.id) AS captured
       FROM run_items i WHERE i.run_id = $1 AND NOT i.superseded AND i.status <> 'queued'`, [runId])).rows;
  if (items.some((i) => i.status === 'done' || i.captured)) return 0;
  const alike = items.filter((i) => { const p = i.status === 'script_failure' ? connectionProblem(i.error) : null; return p?.kind === problem.kind && sameSite(p.url); });
  if (alike.length < UNREACHABLE_AFTER) return 0;
  const stopped = await tx.query(
    `UPDATE run_items SET status = 'script_failure', error = $2, finished_at = now(), available_at = NULL WHERE run_id = $1 AND status = 'queued'`, [runId, error]);
  if (stopped.rowCount) await appendEvents(tx, runId, {}, [{ kind: 'state', text: `the site cannot be reached, so ${stopped.rowCount} more scenario run(s) were not started: ${error}` }]);
  return stopped.rowCount ?? 0;
}

/** Longer than this no claim can last, whatever the scenario does. */
async function longestLease(db: Db, item: RunItemRow): Promise<number> {
  const row = (await db.query<{ settings: unknown }>('SELECT p.settings FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.id = $1', [item.run_id])).rows[0];
  return withDefaults(row?.settings).scriptTimeoutMs + LEASE_MARGIN_MS;
}

/** Only one claim at a time looks at the queue, so that counting a project's running items and adding one is one step. */
const CLAIM_LOCK = 0x5652434c;

/** Atomically claims the next queued item of an active, non-cancelled run whose project is below its limit. */
export async function claimItem(db: Db, workerId: string): Promise<Claimed | null> {
  const item = await withTx(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock($1)', [CLAIM_LOCK]);
    return (await tx.query<Claimed>(
      `WITH next AS (
         SELECT i.id FROM run_items i
           JOIN runs r ON r.id = i.run_id
           JOIN projects p ON p.id = r.project_id
          WHERE i.status = 'queued' AND NOT r.cancel_requested AND r.status IN ('queued', 'running')
            AND (i.available_at IS NULL OR i.available_at <= now())
            AND (p.settings->>'maxParallel' IS NULL OR (p.settings->>'maxParallel')::int > (
              SELECT count(*) FROM run_items b JOIN runs br ON br.id = b.run_id WHERE br.project_id = p.id AND b.status = 'running'))
          ORDER BY i.priority DESC, i.created_at, i.id
          LIMIT 1
          FOR UPDATE OF i SKIP LOCKED
       )
       UPDATE run_items i
          SET status = 'running', phase = 'preparing', current_step = NULL, worker_id = $1, lease_id = gen_random_uuid(), heartbeat_at = now(), started_at = now(),
              available_at = NULL, attempts = i.attempts + 1
         FROM next
        WHERE i.id = next.id
       RETURNING i.id, i.run_id, i.scenario_id, i.viewport, i.row_key, i.browser_key, i.worker_id, i.lease_id, i.attempts`,
      [workerId],
    )).rows[0];
  });
  if (!item) return null;
  await db.query(
    `UPDATE runs SET status = 'running', started_at = COALESCE(started_at, now())
      WHERE id = $1 AND status = 'queued'`,
    [item.run_id],
  );
  // Only for people watching: the item is claimed whether or not this line gets written.
  await appendEvents(db, item.run_id, { itemId: item.id, attempt: item.attempts, worker: workerId }, [{ kind: 'state', text: 'preparing' }]).catch(() => undefined);
  return item;
}

/**
 * Recovers items whose claimant stopped heartbeating. In a run that was cancelled they are cancelled. Items with recorded
 * captures are not retried (their evidence stays and they are marked infra_failure); others are requeued while attempts remain.
 */
export async function recoverOrphans({ db, config }: Pick<WorkerDeps, 'db' | 'config'>, olderThanMs: number): Promise<number> {
  const stale = (await db.query<{ id: string; run_id: string }>(
    `SELECT id, run_id FROM run_items WHERE status = 'running' AND (heartbeat_at IS NULL OR heartbeat_at < now() - ($1::int * interval '1 millisecond'))`, [olderThanMs])).rows;
  let recovered = 0;
  for (const s of stale) {
    await withTx(db, async (tx) => {
      await lockRun(tx, s.run_id);
      // Looked at again under the lock: the worker may have answered, or another server may have recovered it.
      const i = (await tx.query<{ status: ItemStatus; error: string | null; attempts: number; worker_id: string | null }>(
        `UPDATE run_items i SET status = x.status, error = x.error, finished_at = CASE WHEN x.status = 'queued' THEN NULL ELSE now() END,
                worker_id = NULL, lease_id = NULL, phase = NULL, current_step = NULL, heartbeat_at = NULL
           FROM (SELECT o.id, o.worker_id, CASE WHEN r.cancel_requested THEN 'cancelled' WHEN o.attempts >= $3 OR c.any THEN 'infra_failure' ELSE 'queued' END AS status,
                        CASE WHEN r.cancel_requested THEN 'cancelled by user' WHEN o.attempts >= $3 OR c.any THEN 'orphaned: worker heartbeat lost' ELSE 'orphaned: requeued' END AS error
                   FROM run_items o JOIN runs r ON r.id = o.run_id, LATERAL (SELECT EXISTS (SELECT 1 FROM captures WHERE run_item_id = o.id) AS any) c
                  WHERE o.id = $1 AND o.status = 'running' AND (o.heartbeat_at IS NULL OR o.heartbeat_at < now() - ($2::int * interval '1 millisecond')) FOR UPDATE OF o) x
          WHERE i.id = x.id RETURNING i.status, i.error, i.attempts, x.worker_id`, [s.id, olderThanMs, config.maxItemAttempts])).rows[0];
      if (!i) return;
      recovered++;
      await appendEvents(tx, s.run_id, { itemId: s.id, attempt: i.attempts, worker: i.worker_id }, [i.status === 'queued'
        ? { kind: 'retry', text: `attempt ${i.attempts} did not count: its worker stopped answering. Back in the queue` } : { kind: 'state', text: `${i.status}: ${i.error}` }]);
    });
  }
  // Items put back in the queue of a run that was cancelled meanwhile would never be claimed.
  await db.query(
    `UPDATE run_items i SET status = 'cancelled', error = 'cancelled by user', finished_at = now()
       FROM runs r WHERE r.id = i.run_id AND r.cancel_requested AND i.status = 'queued'`);
  // Also catches runs whose last worker could not reach the database to close them.
  await finalizeRunIfDone(db, null);
  return recovered;
}

/** Marks a run finished once no item is queued or running. Without an id, does so for every such run. */
export async function finalizeRunIfDone(db: Db, runId: string | null): Promise<void> {
  const closed = (await db.query<{ id: string; status: string }>(
    `UPDATE runs r
        SET status = CASE WHEN r.cancel_requested THEN 'cancelled' ELSE 'completed' END,
            finished_at = now()
      WHERE ($1::uuid IS NULL OR r.id = $1) AND r.status IN ('queued', 'running')
        AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = r.id AND i.status IN ('queued', 'running'))
      RETURNING r.id, r.status`,
    [runId],
  )).rows;
  for (const r of closed) await appendEvents(db, r.id, {}, [{ kind: 'state', text: r.status }]).catch(() => undefined);
}
