import { executionState, isFailed } from '../../shared/execution.js';
import { environmentChanges, type CaptureEnvironment } from '../capture/environment.js';
import type { Db } from '../db/index.js';

/** Everything known about one scenario run, in one answer, and how it differs from the last time the same scenario worked. */
export async function itemDiagnostics(db: Db, id: string) {
  const item = (await db.query(
    `SELECT i.id, i.run_id, i.scenario_id, i.viewport, i.row_key, i.browser_key, i.status, i.phase, i.current_step, i.attempts, i.retry, i.superseded, i.error, i.diagnostics, i.resources,
            i.failure_sha256, i.created_at, i.started_at, i.finished_at, s.name AS scenario_name, p.id AS project_id, p.name AS project_name,
            r.environment, r.base_url, r.repository, r.branch, r.baseline_branch, r.commit_sha, r.build_url, r.pull_request, r.requested_by
       FROM run_items i JOIN runs r ON r.id = i.run_id JOIN scenarios s ON s.id = i.scenario_id JOIN projects p ON p.id = r.project_id WHERE i.id = $1`, [id])).rows[0];
  if (!item) return null;
  const [files, history, captures, last] = await Promise.all([
    db.query('SELECT id, capture_id, kind, name, at_ms, sha256, expires_at FROM run_artifacts WHERE item_id = $1 ORDER BY kind, at_ms NULLS LAST, position', [id]),
    db.query(`SELECT seq, at, kind, text, attempt, worker FROM run_events WHERE item_id = $1 AND kind IN ('state', 'retry') ORDER BY seq`, [id]),
    db.query(
      `SELECT c.id, d.key, c.status, c.stability, c.current_sha256, c.duration_ms, c.mismatch_pct FROM captures c JOIN capture_definitions d ON d.id = c.capture_definition_id
        WHERE c.run_item_id = $1 ORDER BY c.created_at, c.id`, [id]),
    db.query(
      `SELECT i.id, i.run_id, i.started_at, i.finished_at, i.diagnostics->'environment' AS environment, i.diagnostics->>'browserVersion' AS browser, i.resources, r.commit_sha, r.base_url
         FROM run_items i JOIN runs r ON r.id = i.run_id
        WHERE i.scenario_id = $1 AND i.viewport = $2 AND i.browser_key = $3 AND i.status = 'done' AND r.environment = $4 AND r.baseline_branch IN ('', $5) AND i.created_at < $6 AND i.id <> $7 AND i.row_key = $8
          AND NOT EXISTS (SELECT 1 FROM captures c WHERE c.run_item_id = i.id AND c.status = 'unstable')
        ORDER BY i.created_at DESC LIMIT 1`, [item.scenario_id, item.viewport, item.browser_key, item.environment, item.baseline_branch, item.created_at, id, item.row_key]),
  ]);
  const good = last.rows[0] as { id: string; run_id: string; started_at: Date; finished_at: Date; environment: CaptureEnvironment | null; browser: string | null; commit_sha: string | null; base_url: string } | undefined;
  const scripts = good && item.started_at ? (await db.query<{ revision: number; actor: string; comment: string }>(
    'SELECT revision, actor, comment FROM script_revisions WHERE scenario_id = $1 AND created_at > $2 AND created_at <= $3 ORDER BY revision', [item.scenario_id, good.started_at, item.started_at])).rows : [];
  const tables = good && item.row_key && item.started_at ? (await db.query<{ actor: string }>(
    `SELECT actor FROM audit_events WHERE action = 'scenario.table' AND target = $1 AND created_at > $2 AND created_at <= $3 ORDER BY created_at`, [item.scenario_id, good.started_at, item.started_at])).rows : [];
  const now = item.diagnostics?.environment ?? (item.diagnostics?.browserVersion ? { browser: item.diagnostics.browserVersion } : null);
  return {
    ...item,
    state: executionState(item.status, item.phase),
    failed: isFailed(item.status),
    files: files.rows, history: history.rows, captures: captures.rows,
    lastGood: good ? {
      itemId: good.id, runId: good.run_id, finishedAt: good.finished_at, commit: good.commit_sha,
      seconds: (good.finished_at.getTime() - good.started_at.getTime()) / 1000,
      /** What is different this time. Empty means: nothing this server knows of, so look at the application. */
      differences: [
        ...scripts.map((s) => `the script was changed by ${s.actor} (revision ${s.revision})${s.comment ? `: ${s.comment}` : ''}`),
        ...tables.map((t) => `the table was changed by ${t.actor}`),
        ...(good.commit_sha && item.commit_sha && good.commit_sha !== item.commit_sha ? [`another commit: ${good.commit_sha.slice(0, 8)} → ${item.commit_sha.slice(0, 8)}`] : []),
        ...(good.base_url !== item.base_url ? [`another address: ${good.base_url} → ${item.base_url}`] : []),
        ...environmentChanges(good.environment ?? (good.browser ? { browser: good.browser } : null), now),
      ],
    } : null,
  };
}
