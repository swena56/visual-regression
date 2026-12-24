import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import { withDefaults } from '../routes/schemas.js';
import { createRun } from './runs.js';
import { nextCronTime, parseCron } from './cron.js';

export interface SchedulerLog { (msg: string): void }

/**
 * Starts runs for every enabled schedule whose time has come. Rows are locked with SKIP LOCKED, so several
 * server instances can share one database without starting the same run twice.
 */
export async function runDueSchedules(db: Db, browserKey: string, log: SchedulerLog = () => undefined): Promise<number> {
  return withTx(db, async (tx) => {
    const due = await tx.query(
      `SELECT s.id, s.project_id, s.environment, s.interval_minutes, s.cron, s.timezone, p.settings
       FROM schedules s JOIN projects p ON p.id = s.project_id
       WHERE s.enabled AND s.next_run_at <= now() AND p.archived_at IS NULL
       ORDER BY s.next_run_at
       LIMIT 20
       FOR UPDATE OF s SKIP LOCKED`,
    );
    let started = 0;
    for (const row of due.rows) {
      let runId: string | null = null;
      let error: string | null = null;
      const settings = withDefaults(row.settings);
      if (!settings.environments[row.environment]) {
        error = `environment "${row.environment}" no longer exists`;
        log(`schedule ${row.id}: ${error}; skipped`);
      } else {
        try {
          const run = await createRun(tx, {
            projectId: row.project_id, settings, environment: row.environment, priority: 0,
            requestedBy: `schedule:${String(row.id).slice(0, 8)}`, browserKey,
          });
          runId = run.id;
          started++;
        } catch (err) {
          // Validation problems (no scenarios, viewports removed) do not break the transaction; log and move on.
          error = (err as Error).message;
          log(`schedule ${row.id}: ${error}`);
        }
      }
      await tx.query(
        `UPDATE schedules SET next_run_at = COALESCE($3::timestamptz, now() + (interval_minutes * interval '1 minute')),
                              last_run_id = COALESCE($2, last_run_id),
                              last_attempt_at = now(), last_error = $4
         WHERE id = $1`,
        [row.id, runId, nextRunFor(row), error],
      );
    }
    return started;
  });
}

/**
 * The next fire time for a cron schedule, or null for an interval schedule (the database adds the interval).
 * A cron row that no longer parses is pushed a day out rather than retried every tick.
 */
export function nextRunFor(row: { cron: string | null; timezone: string }, now = new Date()): Date | null {
  if (!row.cron) return null;
  try {
    return nextCronTime(parseCron(row.cron), row.timezone, now);
  } catch {
    return new Date(now.getTime() + 24 * 60 * 60_000);
  }
}

/** Ticks the scheduler on an interval. Overlapping ticks are skipped. */
export function startScheduler(db: Db, opts: { browserKey: string; intervalMs?: number; log?: SchedulerLog }): () => void {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const n = await runDueSchedules(db, opts.browserKey, opts.log);
      if (n > 0) opts.log?.(`scheduler started ${n} run(s)`);
    } catch (err) {
      opts.log?.(`scheduler error: ${(err as Error).message}`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), opts.intervalMs ?? 30_000);
  timer.unref();
  return () => clearInterval(timer);
}
