import type { Db, Tx } from '../db/index.js';

/** Which reference a capture is compared with. `default-now`: a branch run whose merge base is unknown. */
export type BaselineSource = 'default' | 'branch' | 'merge-base' | 'default-now' | 'carried-over';
export interface Checkpoint { captureDefinitionId: string; viewport: string; browserKey: string }
export interface Baseline { headId: string; revision: number; sha256: string | null; source: BaselineSource }
interface HeadRow { id: string; branch: string; current_revision: number; current_sha256: string | null }

/** An approval on a branch is carried over to the default branch for this long. */
const CARRY_OVER_DAYS = 90;

/**
 * Finds the reference for a checkpoint. On the default branch ('') that is its own reference. On another branch:
 *  1. the branch's own reference, once something was approved there;
 *  2. else the default branch's reference as it was at the merge base, so work merged by others since then does not
 *     show up as a change here;
 *  3. else, when the merge base is unknown or older than the recorded history, the default branch's current one.
 * Revisions that belong to no commit (approved in a run without Git details, imported, rolled back) count for everyone.
 */
export async function resolveBaseline(db: Db, c: Checkpoint, branch: string, baseCommits: string[] | null): Promise<Baseline | null> {
  const heads = (await db.query<HeadRow>(
    `SELECT id, branch, current_revision, current_sha256 FROM reference_heads
      WHERE capture_definition_id = $1 AND viewport = $2 AND browser_key = $3 AND branch IN ('', $4)`,
    [c.captureDefinitionId, c.viewport, c.browserKey, branch])).rows;
  const now = (h: HeadRow, source: BaselineSource): Baseline => ({ headId: h.id, revision: h.current_revision, sha256: h.current_sha256, source });
  const own = heads.find((h) => h.branch === branch);
  if (own && (branch === '' || own.current_revision > 0)) return now(own, branch === '' ? 'default' : 'branch');
  const main = heads.find((h) => h.branch === '');
  if (!main || main.current_revision === 0) return null;
  if (!baseCommits?.length) return now(main, 'default-now');
  const at = (await db.query<{ revision: number; sha256: string }>(
    `SELECT v.revision, v.sha256 FROM reference_revisions v LEFT JOIN runs r ON r.id = v.source_run_id
      WHERE v.head_id = $1 AND (r.commit_sha IS NULL OR r.commit_sha = ANY($2)) ORDER BY v.revision DESC LIMIT 1`,
    [main.id, baseCommits])).rows[0];
  return at ? { headId: main.id, revision: at.revision, sha256: at.sha256, source: 'merge-base' } : now(main, 'default-now');
}

/**
 * After a merge: when the default branch now looks exactly like an image a reviewer approved on another branch, that
 * approval is added to the default branch as a revision of kind `merge`. Images must be identical to the byte.
 *
 * An image the default branch had before is never brought back this way: running an old commit again must not undo
 * newer approvals. Returns the new baseline, or null when there is nothing to carry over.
 */
export async function carryOver(
  tx: Tx, c: Checkpoint, compared: Baseline | null,
  capture: { sha256: string; runId: string; scriptRevision: string; browserVersion: string | null; environment?: unknown },
): Promise<Baseline | null> {
  const approved = (await tx.query<{ reviewer: string; branch: string; source_capture_id: string | null }>(
    `SELECT v.reviewer, h.branch, v.source_capture_id FROM reference_revisions v JOIN reference_heads h ON h.id = v.head_id
      WHERE v.sha256 = $4 AND v.kind = 'promote' AND h.branch <> '' AND v.created_at > now() - $5::int * interval '1 day'
        AND h.capture_definition_id = $1 AND h.viewport = $2 AND h.browser_key = $3
      ORDER BY v.created_at DESC LIMIT 1`,
    [c.captureDefinitionId, c.viewport, c.browserKey, capture.sha256, CARRY_OVER_DAYS])).rows[0];
  if (!approved) return null;
  const head = await lockHead(tx, c, '');
  if (head.current_revision !== (compared?.revision ?? 0)) return null;
  if ((await tx.query('SELECT 1 FROM reference_revisions WHERE head_id = $1 AND sha256 = $2 LIMIT 1', [head.id, capture.sha256])).rowCount) return null;
  const revision = head.current_revision + 1;
  await tx.query(
    `INSERT INTO reference_revisions (head_id, revision, kind, sha256, previous_revision, previous_sha256, source_run_id, source_capture_id,
                                      reviewer, comment, browser_key, viewport, script_revision, browser_version, environment)
     VALUES ($1, $2, 'merge', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [head.id, revision, capture.sha256, head.current_revision, head.current_sha256, capture.runId, approved.source_capture_id, approved.reviewer,
      `approved on branch "${approved.branch}"`, c.browserKey, c.viewport, capture.scriptRevision, capture.browserVersion, capture.environment ? JSON.stringify(capture.environment) : null]);
  await tx.query('UPDATE reference_heads SET current_revision = $2, current_sha256 = $3, updated_at = now() WHERE id = $1', [head.id, revision, capture.sha256]);
  await tx.query(`INSERT INTO audit_events (actor, action, target, details) VALUES ('server', 'reference.merge', $1, $2)`,
    [head.id, JSON.stringify({ branch: approved.branch, reviewer: approved.reviewer, newRevision: revision, runId: capture.runId })]);
  return { headId: head.id, revision, sha256: capture.sha256, source: 'carried-over' };
}

/** Finds or creates the reference head of a branch and locks it until the transaction ends. */
export async function lockHead(tx: Tx, c: Checkpoint, branch: string): Promise<{ id: string; current_revision: number; current_sha256: string | null }> {
  const key = [c.captureDefinitionId, c.viewport, c.browserKey, branch];
  await tx.query(
    `INSERT INTO reference_heads (capture_definition_id, viewport, browser_key, branch) VALUES ($1, $2, $3, $4)
     ON CONFLICT (capture_definition_id, viewport, browser_key, branch) DO NOTHING`, key);
  return (await tx.query(
    `SELECT id, current_revision, current_sha256 FROM reference_heads
      WHERE capture_definition_id = $1 AND viewport = $2 AND browser_key = $3 AND branch = $4 FOR UPDATE`, key)).rows[0];
}
