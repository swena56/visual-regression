import { statfs } from 'node:fs/promises';
import { TERMINAL_STATUSES } from '../../shared/execution.js';
import type { Db } from '../db/index.js';

type Sample = [labels: Record<string, string>, value: number];
const escape = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');

/**
 * Current state in the Prometheus text format. Everything is read from the database, so the numbers are right after a
 * restart and with several servers. They are gauges: rates cover the last hour, and retention may delete older rows.
 */
export async function metrics(db: Db, dataDir: string): Promise<string> {
  const out: string[] = [];
  const gauge = (name: string, help: string, samples: Sample[]) => {
    out.push(`# HELP visual_${name} ${help}`, `# TYPE visual_${name} gauge`);
    for (const [labels, value] of samples) {
      const l = Object.entries(labels).map(([k, v]) => `${k}="${escape(v)}"`).join(',');
      out.push(`visual_${name}${l ? `{${l}}` : ''} ${value}`);
    }
  };
  const byStatus = (rows: { status: string; n: number }[], all: readonly string[]): Sample[] =>
    all.map((status) => [{ status }, rows.find((r) => r.status === status)?.n ?? 0]);

  const [queue, oldest, items, duration, captures, tasks, statuses, unsent, disk, workers, retries, resources] = await Promise.all([
    db.query(`SELECT status, count(*)::int AS n FROM run_items WHERE status IN ('queued', 'running') GROUP BY status`),
    db.query(`SELECT COALESCE(extract(epoch FROM now() - min(created_at)), 0)::float8 AS s FROM run_items WHERE status = 'queued'`),
    db.query(`SELECT status, count(*)::int AS n FROM run_items WHERE finished_at > now() - interval '1 hour' GROUP BY status`),
    db.query(`SELECT q, COALESCE(v, 0)::float8 AS v FROM (SELECT unnest(ARRAY[0.5, 0.95]) AS q, unnest(percentile_cont(ARRAY[0.5, 0.95])
                WITHIN GROUP (ORDER BY extract(epoch FROM finished_at - started_at))) AS v
                FROM run_items WHERE status = 'done' AND finished_at > now() - interval '1 hour') x`),
    db.query(`SELECT status, count(*)::int AS n FROM captures WHERE created_at > now() - interval '1 hour' GROUP BY status`),
    db.query(`SELECT task, extract(epoch FROM succeeded_at)::float8 AS at, (error IS NOT NULL)::int AS failed FROM maintenance`),
    db.query(`SELECT count(*)::int AS n FROM runs WHERE status_error IS NOT NULL AND created_at > now() - interval '1 day'`),
    db.query(`SELECT count(*)::int AS n FROM notifications WHERE sent_at IS NULL AND error IS NOT NULL AND created_at > now() - interval '1 day'`),
    statfs(dataDir),
    db.query(`SELECT count(*)::int AS n, COALESCE(sum(slots), 0)::int AS slots FROM workers WHERE stopped_at IS NULL AND heartbeat_at > now() - interval '30 seconds'`),
    db.query(`SELECT count(*)::int AS n FROM run_events WHERE kind = 'retry' AND item_id IS NOT NULL AND at > now() - interval '1 hour'`),
    db.query(`SELECT COALESCE(max((resources->>'peakMemoryMb')::float8), 0) AS memory, COALESCE(sum((resources->>'cpuMs')::float8), 0) / 1000 AS cpu FROM run_items WHERE finished_at > now() - interval '1 hour'`),
  ]);
  gauge('queue_items', 'Scenario runs waiting or running now.', byStatus(queue.rows, ['queued', 'running']));
  gauge('queue_oldest_seconds', 'How long the oldest waiting item has waited.', [[{}, oldest.rows[0].s]]);
  gauge('items_finished_last_hour', 'Scenario runs finished in the last hour.', byStatus(items.rows, TERMINAL_STATUSES));
  gauge('item_duration_seconds', 'Duration of successful scenario runs in the last hour.', duration.rows.map((r) => [{ quantile: String(r.q) }, r.v]));
  gauge('workers', 'Workers that answered in the last 30 seconds.', [[{}, workers.rows[0].n]]);
  gauge('worker_slots', 'Scenario runs those workers can do at the same time.', [[{}, workers.rows[0].slots]]);
  gauge('attempts_repeated_last_hour', 'Attempts of the last hour that did not count, because the browser, the worker or the database failed.', [[{}, retries.rows[0].n]]);
  gauge('item_peak_memory_megabytes', 'Most memory a scenario and its browser used in the last hour.', [[{}, resources.rows[0].memory]]);
  gauge('items_cpu_seconds_last_hour', 'Processor time of all scenarios finished in the last hour.', [[{}, resources.rows[0].cpu]]);
  gauge('captures_last_hour', 'Captures made in the last hour.', byStatus(captures.rows, ['passed', 'visual_change', 'missing_reference', 'unstable', 'script_failure', 'infra_failure']));
  gauge('commit_status_errors_last_day', 'Runs of the last day whose commit status could not be posted.', [[{}, statuses.rows[0].n]]);
  gauge('notification_errors_last_day', 'Notifications of the last day that could not be delivered so far.', [[{}, unsent.rows[0].n]]);
  gauge('maintenance_last_success_timestamp_seconds', 'When automatic backup or clean-up last succeeded.', tasks.rows.filter((r) => r.at !== null).map((r) => [{ task: r.task }, r.at]));
  gauge('maintenance_failed', '1 when the last automatic backup or clean-up failed.', tasks.rows.map((r) => [{ task: r.task }, r.failed]));
  gauge('disk_free_bytes', 'Free space where images are stored.', [[{}, disk.bavail * disk.bsize]]);
  gauge('disk_size_bytes', 'Size of the disk where images are stored.', [[{}, disk.blocks * disk.bsize]]);
  return `${out.join('\n')}\n`;
}
