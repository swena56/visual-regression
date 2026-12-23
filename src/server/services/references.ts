import type { PoolClient } from 'pg';
import { withTx, type Db, type Tx } from '../db/index.js';

export class ConflictError extends Error {
  constructor(message: string, public readonly details: unknown) {
    super(message);
  }
}

export class ValidationError extends Error {}

export interface PromotionRequest {
  items: { captureId: string; expectedRevision: number }[];
  reviewer: string;
  comment: string;
}

export interface PromotedItem {
  captureId: string;
  headId: string;
  previousRevision: number;
  newRevision: number;
  sha256: string;
}

interface CaptureForPromotion {
  id: string;
  run_id: string;
  status: string;
  review_status: string;
  capture_definition_id: string;
  viewport: string;
  browser_key: string;
  reference_head_id: string | null;
  reference_revision: number;
  reference_sha256: string | null;
  current_sha256: string | null;
  stability: { scriptRevision?: string };
  run_status: string;
}

const ELIGIBLE_STATUSES = new Set(['visual_change', 'missing_reference']);

/** Preview: what would happen for each capture, without writing anything. */
export async function previewPromotion(db: Db, captureIds: string[]) {
  const res = await db.query(
    `SELECT c.id, c.status, c.review_status, c.viewport, c.browser_key, c.reference_revision,
            c.reference_sha256, c.current_sha256, c.reference_head_id, c.mismatch_pct,
            c.stability->>'scriptRevision' AS script_revision,
            r.status AS run_status, s.name AS scenario_name, cd.key AS capture_key,
            h.current_revision AS head_revision, h.current_sha256 AS head_sha256
       FROM captures c
       JOIN runs r ON r.id = c.run_id
       JOIN capture_definitions cd ON cd.id = c.capture_definition_id
       JOIN scenarios s ON s.id = cd.scenario_id
  LEFT JOIN reference_heads h ON h.id = c.reference_head_id
      WHERE c.id = ANY($1::uuid[])`,
    [captureIds],
  );
  return res.rows.map((c) => {
    const reasons: string[] = [];
    if (!ELIGIBLE_STATUSES.has(c.status)) reasons.push(`status "${c.status}" cannot be promoted`);
    if (c.run_status !== 'completed') reasons.push('run has not completed');
    if (!c.current_sha256) reasons.push('no captured image');
    if (c.review_status === 'promoted') reasons.push('already promoted');
    const currentHead = c.head_revision ?? 0;
    if (currentHead !== c.reference_revision) {
      reasons.push(`reference changed since comparison (compared r${c.reference_revision}, now r${currentHead})`);
    }
    return {
      captureId: c.id,
      scenarioName: c.scenario_name,
      captureKey: c.capture_key,
      viewport: c.viewport,
      browserKey: c.browser_key,
      status: c.status,
      eligible: reasons.length === 0,
      reasons,
      expectedRevision: c.reference_revision,
      currentReferenceRevision: currentHead,
      currentReferenceSha256: c.head_sha256,
      proposedSha256: c.current_sha256,
      mismatchPct: c.mismatch_pct,
      scriptRevision: c.script_revision,
    };
  });
}

/**
 * Promotes the requested captures in ONE transaction. If any item is ineligible or stale, nothing is
 * written and a ConflictError lists every problem, so a partially applied promotion cannot happen.
 *
 * Concurrency: each target head is locked with SELECT ... FOR UPDATE. The reviewer's expected
 * revision must equal the head's current revision AND the head's sha must equal the sha the comparison
 * used. A concurrent promotion therefore makes the slower one fail with a stale conflict.
 */
export async function promoteCaptures(db: Db, req: PromotionRequest): Promise<PromotedItem[]> {
  if (req.items.length === 0) throw new ValidationError('no captures selected');
  const ids = req.items.map((i) => i.captureId);
  if (new Set(ids).size !== ids.length) throw new ValidationError('duplicate captures in selection');

  return withTx(db, async (tx) => {
    const problems: { captureId: string; reason: string }[] = [];
    const promoted: PromotedItem[] = [];

    for (const item of req.items) {
      const cap = await loadCaptureForUpdate(tx, item.captureId);
      if (!cap) {
        problems.push({ captureId: item.captureId, reason: 'capture not found' });
        continue;
      }
      if (!ELIGIBLE_STATUSES.has(cap.status)) {
        problems.push({ captureId: item.captureId, reason: `status "${cap.status}" cannot be promoted` });
        continue;
      }
      if (cap.run_status !== 'completed') {
        problems.push({ captureId: item.captureId, reason: 'run has not completed' });
        continue;
      }
      if (cap.review_status === 'promoted') {
        problems.push({ captureId: item.captureId, reason: 'already promoted' });
        continue;
      }
      if (!cap.current_sha256) {
        problems.push({ captureId: item.captureId, reason: 'no captured image' });
        continue;
      }

      // Find-or-create the head, then lock it.
      await tx.query(
        `INSERT INTO reference_heads (capture_definition_id, viewport, browser_key)
         VALUES ($1, $2, $3) ON CONFLICT (capture_definition_id, viewport, browser_key) DO NOTHING`,
        [cap.capture_definition_id, cap.viewport, cap.browser_key],
      );
      const headRes = await tx.query<{ id: string; current_revision: number; current_sha256: string | null }>(
        `SELECT id, current_revision, current_sha256 FROM reference_heads
          WHERE capture_definition_id = $1 AND viewport = $2 AND browser_key = $3 FOR UPDATE`,
        [cap.capture_definition_id, cap.viewport, cap.browser_key],
      );
      const head = headRes.rows[0];

      if (item.expectedRevision !== cap.reference_revision
        || head.current_revision !== item.expectedRevision
        || head.current_sha256 !== cap.reference_sha256) {
        problems.push({
          captureId: item.captureId,
          reason: `stale review: compared against r${cap.reference_revision}, reference is now r${head.current_revision}`,
        });
        continue;
      }

      const newRevision = head.current_revision + 1;
      await tx.query(
        `INSERT INTO reference_revisions (
           head_id, revision, kind, sha256, previous_revision, previous_sha256,
           source_run_id, source_capture_id, reviewer, comment, browser_key, viewport, script_revision)
         VALUES ($1, $2, 'promote', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          head.id, newRevision, cap.current_sha256, head.current_revision, head.current_sha256,
          cap.run_id, cap.id, req.reviewer, req.comment, cap.browser_key, cap.viewport,
          cap.stability?.scriptRevision ?? 'unknown',
        ],
      );
      await tx.query(
        'UPDATE reference_heads SET current_revision = $2, current_sha256 = $3, updated_at = now() WHERE id = $1',
        [head.id, newRevision, cap.current_sha256],
      );
      await tx.query(
        `UPDATE captures SET review_status = 'promoted', reviewed_by = $2, review_comment = $3 WHERE id = $1`,
        [cap.id, req.reviewer, req.comment],
      );
      promoted.push({
        captureId: cap.id,
        headId: head.id,
        previousRevision: head.current_revision,
        newRevision,
        sha256: cap.current_sha256,
      });
    }

    if (problems.length > 0) {
      throw new ConflictError('promotion rejected; nothing was changed', problems);
    }
    await audit(tx, req.reviewer, 'reference.promote', `captures:${ids.length}`, { promoted });
    return promoted;
  });
}

async function loadCaptureForUpdate(tx: Tx | PoolClient, captureId: string): Promise<CaptureForPromotion | null> {
  const res = await tx.query<CaptureForPromotion>(
    `SELECT c.id, c.run_id, c.status, c.review_status, c.capture_definition_id, c.viewport, c.browser_key,
            c.reference_head_id, c.reference_revision, c.reference_sha256, c.current_sha256, c.stability,
            r.status AS run_status
       FROM captures c JOIN runs r ON r.id = c.run_id
      WHERE c.id = $1 FOR UPDATE OF c`,
    [captureId],
  );
  return res.rows[0] ?? null;
}

/**
 * Rolls a head back to an earlier revision. This appends a NEW revision that points at the old
 * image, so newer history stays visible and nothing is deleted.
 */
export async function rollbackReference(
  db: Db,
  args: { headId: string; toRevision: number; expectedRevision: number; reviewer: string; comment: string },
) {
  return withTx(db, async (tx) => {
    const headRes = await tx.query<{ current_revision: number; current_sha256: string | null; viewport: string; browser_key: string }>(
      'SELECT current_revision, current_sha256, viewport, browser_key FROM reference_heads WHERE id = $1 FOR UPDATE',
      [args.headId],
    );
    const head = headRes.rows[0];
    if (!head) throw new ValidationError('reference head not found');
    if (head.current_revision !== args.expectedRevision) {
      throw new ConflictError('stale rollback: reference changed', { currentRevision: head.current_revision });
    }
    if (args.toRevision >= head.current_revision) throw new ValidationError('rollback target must be an older revision');
    const target = await tx.query<{ sha256: string }>(
      'SELECT sha256 FROM reference_revisions WHERE head_id = $1 AND revision = $2',
      [args.headId, args.toRevision],
    );
    if (!target.rows[0]) throw new ValidationError(`revision ${args.toRevision} does not exist`);
    const newRevision = head.current_revision + 1;
    await tx.query(
      `INSERT INTO reference_revisions (
         head_id, revision, kind, sha256, previous_revision, previous_sha256, rolled_back_to,
         reviewer, comment, browser_key, viewport, script_revision)
       VALUES ($1, $2, 'rollback', $3, $4, $5, $6, $7, $8, $9, $10, 'rollback')`,
      [
        args.headId, newRevision, target.rows[0].sha256, head.current_revision, head.current_sha256,
        args.toRevision, args.reviewer, args.comment || `rollback to r${args.toRevision}`, head.browser_key, head.viewport,
      ],
    );
    await tx.query(
      'UPDATE reference_heads SET current_revision = $2, current_sha256 = $3, updated_at = now() WHERE id = $1',
      [args.headId, newRevision, target.rows[0].sha256],
    );
    await audit(tx, args.reviewer, 'reference.rollback', args.headId, { toRevision: args.toRevision, newRevision });
    return { newRevision, sha256: target.rows[0].sha256 };
  });
}

export async function audit(tx: Tx | PoolClient | Db, actor: string, action: string, target: string, details: unknown) {
  await tx.query('INSERT INTO audit_events (actor, action, target, details) VALUES ($1, $2, $3, $4)',
    [actor, action, target, JSON.stringify(details)]);
}

/**
 * Retires references, so runs are no longer expected to capture them, or brings them back. Images and history are
 * kept either way. All or nothing. A retired page that is captured again comes back by itself (see the executor).
 */
export async function setRetired(db: Db, req: { headIds: string[]; retired: boolean; reviewer: string; comment: string }): Promise<{ changed: number }> {
  return withTx(db, async (tx) => {
    const ids = [...new Set(req.headIds)];
    const heads = (await tx.query<{ id: string; retired_at: Date | null }>(
      'SELECT id, retired_at FROM reference_heads WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids])).rows;
    if (heads.length !== ids.length) throw new ValidationError('some of these references no longer exist; reload and try again');
    const changing = heads.filter((h) => (h.retired_at !== null) !== req.retired).map((h) => h.id);
    if (changing.length === 0) return { changed: 0 };
    await tx.query(
      `UPDATE reference_heads SET retired_at = CASE WHEN $2 THEN now() END, retired_by = CASE WHEN $2 THEN $3 END WHERE id = ANY($1::uuid[])`,
      [changing, req.retired, req.reviewer]);
    for (const id of changing) await audit(tx, req.reviewer, req.retired ? 'reference.retire' : 'reference.unretire', id, { comment: req.comment });
    return { changed: changing.length };
  });
}
