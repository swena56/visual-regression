import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { runVerdict } from './verdict.js';

export type CommitState = 'pending' | 'success' | 'failure' | 'error';
type StatusConfig = Pick<Config, 'githubToken' | 'githubApiUrl' | 'publicUrl'>;

const MAX_ATTEMPTS = 8;
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * What a commit should show for a run. Green means every capture passed, or every change was made a reference by a
 * reviewer. A run that proves nothing (cancelled, partial, empty) is an error, never green.
 */
export async function commitState(db: Db, runId: string): Promise<{ state: CommitState; description: string } | null> {
  const v = await runVerdict(db, runId);
  if (!v) return null;
  const aside = (v.passedOnRetry.length ? `, ${v.passedOnRetry.length} passed on retry` : '') + (v.setAside.length ? `, ${v.setAside.length} set aside` : '');
  const total = Object.values(v.captureCounts).reduce((a, b) => a + b, 0);
  if (v.verdict === 'pending') return { state: 'pending', description: 'Visual tests are running' };
  if (v.verdict === 'pass') return { state: 'success', description: `${total} capture(s), no changes${aside}` };
  if (v.verdict === 'incomplete') return { state: 'error', description: `No result: ${v.reasons.join('; ')}` };
  const open = (await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM captures WHERE run_id = $1 AND status <> 'passed' AND review_status <> 'promoted' AND aside IS NULL AND NOT superseded`, [runId])).rows[0].n;
  if (open === 0 && v.failedItems.length === 0) {
    return { state: 'success', description: `Changes approved, ${total} capture(s) in total${aside}` };
  }
  return { state: 'failure', description: open ? `${open} of ${total} capture(s) need review${aside}` : v.reasons.join('; ') };
}

/**
 * Brings GitHub up to date with every run that has a commit. Reads what to do from the database, so a restart or an
 * unreachable GitHub delays a status but does not lose it. Returns how many statuses were sent.
 */
export async function reportCommitStatuses(db: Db, config: StatusConfig, log: (msg: string) => void, fetchFn: typeof fetch = fetch): Promise<number> {
  if (!config.githubToken) return 0;
  // Claiming a run moves its next attempt a minute out, so two servers do not report it at the same time.
  const due = (await db.query<{ id: string; repository: string; commit_sha: string; environment: string; project: string; reported: string | null; attempts: number }>(
    `UPDATE runs r SET status_next_at = now() + interval '1 minute', status_due = false, status_attempts = r.status_attempts + 1
       FROM projects p
      WHERE p.id = r.project_id AND r.id IN (
        SELECT id FROM runs
         WHERE commit_sha IS NOT NULL AND repository IS NOT NULL AND status_attempts < $1
           AND (status_next_at IS NULL OR status_next_at <= now())
           AND (status_reported IS NULL OR status_due OR (status_reported = 'pending' AND status IN ('completed', 'cancelled')))
         ORDER BY created_at LIMIT 20 FOR UPDATE SKIP LOCKED)
      RETURNING r.id, r.repository, r.commit_sha, r.environment, p.name AS project, r.status_reported AS reported, r.status_attempts AS attempts`,
    [MAX_ATTEMPTS])).rows;
  let sent = 0;
  for (const run of due) {
    try {
      const next = await commitState(db, run.id);
      if (!next) continue;
      if (next.state !== run.reported) {
        await postStatus(config, run, next, fetchFn);
        sent++;
      }
      await db.query(
        `UPDATE runs SET status_reported = $2, status_attempts = 0, status_next_at = NULL, status_error = NULL WHERE id = $1`, [run.id, next.state]);
    } catch (err) {
      const message = (err as Error).message.slice(0, 500);
      const last = run.attempts >= MAX_ATTEMPTS;
      log(`commit status for run ${run.id}: ${message}${last ? '; giving up' : ''}`);
      await db.query(
        `UPDATE runs SET status_due = true, status_error = $2, status_next_at = now() + least(power(2, status_attempts) * 5, 3600) * interval '1 second' WHERE id = $1`,
        [run.id, message]);
    }
  }
  return sent;
}

async function postStatus(
  config: StatusConfig, run: { id: string; repository: string; commit_sha: string; environment: string; project: string },
  status: { state: CommitState; description: string }, fetchFn: typeof fetch,
): Promise<void> {
  const res = await fetchFn(`${config.githubApiUrl}/repos/${run.repository}/statuses/${run.commit_sha}`, {
    method: 'POST',
    // The token must not follow a redirect to another host.
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${config.githubToken}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'visual-regression',
    },
    body: JSON.stringify({
      state: status.state,
      // GitHub refuses descriptions over 140 characters.
      description: status.description.length > 140 ? `${status.description.slice(0, 137)}...` : status.description,
      context: `visual/${run.project}/${run.environment}`,
      ...(config.publicUrl ? { target_url: `${config.publicUrl}/#/runs?id=${run.id}` } : {}),
    }),
  });
  if (!res.ok) {
    const detail = ((await res.json().catch(() => null)) as { message?: string } | null)?.message;
    throw new Error(`GitHub answered ${res.status}${detail ? `: ${detail}` : ''} for ${run.repository}@${run.commit_sha.slice(0, 12)}`);
  }
  await res.body?.cancel();
}
