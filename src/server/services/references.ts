import type { PoolClient } from 'pg';
import { withTx, type Db, type Tx } from '../db/index.js';
import { environmentChanges, type CaptureEnvironment } from '../capture/environment.js';
import { lockHead } from './baselines.js';

export class ConflictError extends Error {
  constructor(message: string, public readonly details: unknown) {
    super(message);
  }
}

export class ValidationError extends Error {}

/** Reads an image and checks it. Rejects when it is missing or damaged. */
export type VerifyImage = (sha256: string) => Promise<unknown>;

export interface PromotionRequest {
  /** `expectedReview`: the decision the reviewer saw. When somebody else decided differently since, nothing is promoted. */
  items: { captureId: string; expectedRevision: number; expectedReview?: string }[];
  reviewer: string;
  comment: string;
  verify?: VerifyImage;
  /** Whether the reviewer accepted that these images were made in another environment than their references. Undefined: not asked. */
  acceptEnvironmentChange?: boolean;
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
  browser_version: string | null;
  /** The branch whose references the run uses, and the branch of the reference it was compared with ('' = default). */
  superseded: boolean;
  baseline_branch: string;
  reference_branch: string | null;
  run_status: string;
  item_status: string;
  environment: CaptureEnvironment | null;
  reference_environment: Partial<CaptureEnvironment> | null;
  reviewed_by: string | null;
}

/** The environment a reference was made in. Before migration 022 only its browser version was recorded. */
const HEAD_ENVIRONMENT = (head: string, revision: string) => `(SELECT COALESCE(v.environment, CASE WHEN v.browser_version IS NOT NULL THEN jsonb_build_object('browser', v.browser_version) END)
              FROM reference_revisions v WHERE v.head_id = ${head} AND v.revision = ${revision})`;

const ELIGIBLE_STATUSES = new Set(['visual_change', 'missing_reference']);

/** Preview: what would happen for each capture, without writing anything. */
export async function previewPromotion(db: Db, captureIds: string[]) {
  const res = await db.query(
    `SELECT c.id, c.status, c.superseded, c.review_status, c.viewport, c.browser_key, c.reference_revision,
            c.reference_sha256, c.current_sha256, c.reference_head_id, c.mismatch_pct,
            c.stability->>'scriptRevision' AS script_revision, c.environment, i.status AS item_status, c.reviewed_by,
            ${HEAD_ENVIRONMENT('c.reference_head_id', 'c.reference_revision')} AS reference_environment,
            r.status AS run_status, s.name AS scenario_name, cd.key AS capture_key,
            r.baseline_branch, compared.branch AS reference_branch, h.current_revision AS head_revision, h.current_sha256 AS head_sha256
       FROM captures c
       JOIN runs r ON r.id = c.run_id
       JOIN run_items i ON i.id = c.run_item_id
       JOIN capture_definitions cd ON cd.id = c.capture_definition_id
       JOIN scenarios s ON s.id = cd.scenario_id
  LEFT JOIN reference_heads compared ON compared.id = c.reference_head_id
  LEFT JOIN reference_heads h ON h.capture_definition_id = c.capture_definition_id AND h.viewport = c.viewport
            AND h.browser_key = c.browser_key AND h.branch = r.baseline_branch
      WHERE c.id = ANY($1::uuid[])`,
    [captureIds],
  );
  return res.rows.map((c) => {
    const reasons: string[] = [];
    if (!ELIGIBLE_STATUSES.has(c.status)) reasons.push(`status "${c.status}" cannot be promoted`);
    if (c.run_status !== 'completed') reasons.push('run has not completed');
    else if (c.item_status !== 'done') reasons.push('its scenario did not finish');
    if (c.superseded) reasons.push('replaced by a retry');
    if (!c.current_sha256) reasons.push('no captured image');
    if (c.review_status === 'promoted') reasons.push('already promoted');
    const currentHead = c.head_revision ?? 0;
    // Compared with the default branch: approving starts this branch's own references.
    const startsBranch = c.reference_branch !== null && c.reference_branch !== c.baseline_branch;
    if (currentHead !== (startsBranch ? 0 : c.reference_revision)) {
      reasons.push(`reference changed since comparison (compared r${c.reference_revision}, now r${currentHead})`);
    }
    return {
      captureId: c.id,
      scenarioName: c.scenario_name,
      captureKey: c.capture_key,
      viewport: c.viewport,
      browserKey: c.browser_key,
      status: c.status,
      reviewStatus: c.review_status,
      reviewedBy: c.reviewed_by,
      /** How this image's environment differs from that of its reference. */
      environmentChanges: environmentChanges(c.reference_environment, c.environment),
      eligible: reasons.length === 0,
      reasons,
      expectedRevision: c.reference_revision,
      /** '' is the default branch. */
      branch: c.baseline_branch,
      newRevision: currentHead + 1,
      currentReferenceRevision: startsBranch && currentHead === 0 ? c.reference_revision : currentHead,
      currentReferenceSha256: startsBranch && currentHead === 0 ? c.reference_sha256 : c.head_sha256,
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
  // Always in the same order, so two people promoting overlapping selections wait for each other instead of deadlocking.
  const items = [...req.items].sort((a, b) => (a.captureId < b.captureId ? -1 : 1));

  return withTx(db, async (tx) => {
    const problems: { captureId: string; reason: string }[] = [];
    const promoted: PromotedItem[] = [];

    for (const item of items) {
      const cap = await loadCaptureForUpdate(tx, item.captureId);
      if (!cap) {
        problems.push({ captureId: item.captureId, reason: 'capture not found' });
        continue;
      }
      if (cap.superseded) {
        problems.push({ captureId: item.captureId, reason: 'replaced by a retry' });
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
      if (cap.item_status !== 'done') {
        problems.push({ captureId: item.captureId, reason: 'its scenario did not finish' });
        continue;
      }
      if (cap.review_status === 'promoted') {
        problems.push({ captureId: item.captureId, reason: 'already promoted' });
        continue;
      }
      if (item.expectedReview !== undefined && item.expectedReview !== cap.review_status) {
        problems.push({ captureId: item.captureId, reason: `${cap.reviewed_by ?? 'somebody'} set it to "${cap.review_status}" since you looked` });
        continue;
      }
      if (!cap.current_sha256) {
        problems.push({ captureId: item.captureId, reason: 'no captured image' });
        continue;
      }

      const head = await lockHead(tx, { captureDefinitionId: cap.capture_definition_id, viewport: cap.viewport, browserKey: cap.browser_key }, cap.baseline_branch);
      // Compared with this branch's own reference: it must still be the same one. Compared with the default branch's:
      // this approval starts the branch's own references, so nobody else may have done that since.
      const fresh = cap.reference_branch === null || cap.reference_branch === cap.baseline_branch
        ? head.current_revision === cap.reference_revision && head.current_sha256 === cap.reference_sha256
        : head.current_revision === 0;
      if (item.expectedRevision !== cap.reference_revision || !fresh) {
        problems.push({
          captureId: item.captureId,
          reason: `stale review: compared against r${cap.reference_revision}, reference is now r${head.current_revision}`,
        });
        continue;
      }

      const differs = environmentChanges(cap.reference_environment, cap.environment);
      if (differs.length && req.acceptEnvironmentChange === false) {
        problems.push({ captureId: item.captureId, reason: `made in another environment than its reference (${differs.join('; ')})` });
        continue;
      }
      try {
        await req.verify?.(cap.current_sha256);
      } catch (err) {
        problems.push({ captureId: item.captureId, reason: `its image cannot be used: ${(err as Error).message}` });
        continue;
      }

      const newRevision = head.current_revision + 1;
      await tx.query(
        `INSERT INTO reference_revisions (
           head_id, revision, kind, sha256, previous_revision, previous_sha256,
           source_run_id, source_capture_id, reviewer, comment, browser_key, viewport, script_revision, browser_version, environment)
         VALUES ($1, $2, 'promote', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          head.id, newRevision, cap.current_sha256, head.current_revision, head.current_sha256,
          cap.run_id, cap.id, req.reviewer, req.comment, cap.browser_key, cap.viewport,
          cap.stability?.scriptRevision ?? 'unknown', cap.browser_version, cap.environment ? JSON.stringify(cap.environment) : null,
        ],
      );
      await tx.query(
        'UPDATE reference_heads SET current_revision = $2, current_sha256 = $3, updated_at = now() WHERE id = $1',
        [head.id, newRevision, cap.current_sha256],
      );
      await tx.query(
        `UPDATE captures SET review_status = 'promoted', reviewed_by = $2, review_comment = $3, reviewed_at = now() WHERE id = $1`,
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
    // Approving the last open change turns the commit green.
    await tx.query(
      `UPDATE runs SET status_due = true, status_attempts = 0, status_next_at = NULL
        WHERE commit_sha IS NOT NULL AND id IN (SELECT run_id FROM captures WHERE id = ANY($1::uuid[]))`, [ids]);
    await audit(tx, req.reviewer, 'reference.promote', `captures:${ids.length}`, { promoted });
    return promoted;
  });
}

async function loadCaptureForUpdate(tx: Tx | PoolClient, captureId: string): Promise<CaptureForPromotion | null> {
  const res = await tx.query<CaptureForPromotion>(
    `SELECT c.id, c.run_id, c.status, c.superseded, c.review_status, c.capture_definition_id, c.viewport, c.browser_key,
            c.reference_head_id, c.reference_revision, c.reference_sha256, c.current_sha256, c.stability, c.browser_version,
            c.environment, c.reviewed_by, i.status AS item_status, ${HEAD_ENVIRONMENT('c.reference_head_id', 'c.reference_revision')} AS reference_environment,
            r.status AS run_status, r.baseline_branch, (SELECT h.branch FROM reference_heads h WHERE h.id = c.reference_head_id) AS reference_branch
       FROM captures c JOIN runs r ON r.id = c.run_id JOIN run_items i ON i.id = c.run_item_id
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
  args: { headId: string; toRevision: number; expectedRevision: number; reviewer: string; comment: string; verify?: VerifyImage },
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
    const target = await tx.query<{ sha256: string; browser_version: string | null; environment: unknown }>(
      'SELECT sha256, browser_version, environment FROM reference_revisions WHERE head_id = $1 AND revision = $2',
      [args.headId, args.toRevision],
    );
    if (!target.rows[0]) throw new ValidationError(`revision ${args.toRevision} does not exist`);
    try {
      await args.verify?.(target.rows[0].sha256);
    } catch (err) {
      throw new ValidationError(`the image of revision ${args.toRevision} cannot be used: ${(err as Error).message}`);
    }
    const newRevision = head.current_revision + 1;
    await tx.query(
      `INSERT INTO reference_revisions (
         head_id, revision, kind, sha256, previous_revision, previous_sha256, rolled_back_to,
         reviewer, comment, browser_key, viewport, script_revision, browser_version, environment)
       VALUES ($1, $2, 'rollback', $3, $4, $5, $6, $7, $8, $9, $10, 'rollback', $11, $12)`,
      [
        args.headId, newRevision, target.rows[0].sha256, head.current_revision, head.current_sha256,
        args.toRevision, args.reviewer, args.comment || `rollback to r${args.toRevision}`, head.browser_key, head.viewport,
        target.rows[0].browser_version, target.rows[0].environment ? JSON.stringify(target.rows[0].environment) : null,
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
 * kept either way. All or nothing. With the run of a branch, the pages are retired on that branch only. A retired page that is captured again comes back by itself (see the executor).
 */
export async function setRetired(db: Db, req: { headIds: string[]; retired: boolean; reviewer: string; comment: string; runId?: string }): Promise<{ changed: number }> {
  return withTx(db, async (tx) => {
    let ids = [...new Set(req.headIds)];
    const branch = req.runId ? (await tx.query<{ baseline_branch: string }>('SELECT baseline_branch FROM runs WHERE id = $1', [req.runId])).rows[0]?.baseline_branch : undefined;
    if (branch) {
      const pages = (await tx.query<{ capture_definition_id: string; viewport: string; browser_key: string }>(
        'SELECT capture_definition_id, viewport, browser_key FROM reference_heads WHERE id = ANY($1::uuid[]) ORDER BY id', [ids])).rows;
      if (pages.length !== ids.length) throw new ValidationError('some of these references no longer exist; reload and try again');
      ids = [];
      for (const p of pages) ids.push((await lockHead(tx, { captureDefinitionId: p.capture_definition_id, viewport: p.viewport, browserKey: p.browser_key }, branch)).id);
    }
    const heads = (await tx.query<{ id: string; retired_at: Date | null }>(
      'SELECT id, retired_at FROM reference_heads WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [ids])).rows;
    if (heads.length !== ids.length) throw new ValidationError('some of these references no longer exist; reload and try again');
    const changing = heads.filter((h) => (h.retired_at !== null) !== req.retired).map((h) => h.id);
    if (changing.length === 0) return { changed: 0 };
    await tx.query(
      `UPDATE reference_heads SET retired_at = CASE WHEN $2 THEN now() END, retired_by = CASE WHEN $2 THEN $3 END WHERE id = ANY($1::uuid[])`,
      [changing, req.retired, req.reviewer]);
    // Runs that were incomplete because of these pages may have a result now.
    await tx.query(
      `UPDATE runs SET status_due = true, status_attempts = 0, status_next_at = NULL
        WHERE commit_sha IS NOT NULL AND created_at > now() - interval '30 days' AND id IN (
          SELECT i.run_id FROM run_items i JOIN capture_definitions d ON d.scenario_id = i.scenario_id
            JOIN reference_heads h ON h.capture_definition_id = d.id WHERE h.id = ANY($1::uuid[]))`, [changing]);
    for (const id of changing) await audit(tx, req.reviewer, req.retired ? 'reference.retire' : 'reference.unretire', id, { comment: req.comment });
    return { changed: changing.length };
  });
}

/** Current references whose image is missing or damaged on disk. Reads every one of them. */
export async function brokenReferences(db: Db, verify: VerifyImage): Promise<{ checked: number; broken: { headId: string; project: string; scenario: string; key: string; viewport: string; branch: string; revision: number; problem: string }[] }> {
  const heads = (await db.query<{ headId: string; project: string; scenario: string; key: string; viewport: string; branch: string; revision: number; sha: string }>(
    `SELECT h.id AS "headId", p.name AS project, s.name AS scenario, d.key, h.viewport, h.branch, h.current_revision AS revision, h.current_sha256 AS sha
       FROM reference_heads h JOIN capture_definitions d ON d.id = h.capture_definition_id JOIN scenarios s ON s.id = d.scenario_id JOIN projects p ON p.id = s.project_id
      WHERE h.current_sha256 IS NOT NULL ORDER BY p.name, s.name, d.key, h.viewport, h.branch`)).rows;
  const problems = new Map<string, string | null>();
  for (const { sha } of heads) {
    if (!problems.has(sha)) problems.set(sha, await verify(sha).then(() => null, (err: Error) => err.message));
  }
  return { checked: heads.length, broken: heads.filter((h) => problems.get(h.sha)).map(({ sha, ...h }) => ({ ...h, problem: problems.get(sha)! })) };
}

export interface ReviewRequest { captureIds: string[]; decision: 'approved' | 'rejected' | 'pending'; comment: string; reviewer: string; /** The decision each capture had when the reviewer looked. */ expected?: Record<string, string> }

/** Records a decision on captures. All or nothing when `expected` shows that somebody else decided differently meanwhile. */
export async function reviewCaptures(db: Db, r: ReviewRequest): Promise<number> {
  return withTx(db, async (tx) => {
    if (r.expected) {
      const now = (await tx.query<{ id: string; review_status: string; reviewed_by: string | null }>(
        'SELECT id, review_status, reviewed_by FROM captures WHERE id = ANY($1::uuid[]) AND NOT superseded ORDER BY id FOR UPDATE', [r.captureIds])).rows;
      const changed = now.filter((c) => r.expected![c.id] !== undefined && c.review_status !== r.expected![c.id] && c.review_status !== r.decision);
      if (changed.length) {
        throw new ConflictError('somebody else decided on this meanwhile; nothing was changed',
          changed.map((c) => ({ captureId: c.id, reason: `${c.reviewed_by ?? 'somebody'} set it to "${c.review_status}"` })));
      }
    }
    const done = await tx.query(
      `UPDATE captures SET review_status = $2, review_comment = $3, reviewed_by = $4,
              reviewed_at = CASE WHEN $2 = 'pending' THEN NULL ELSE now() END
        WHERE id = ANY($1::uuid[]) AND review_status <> 'promoted' AND NOT superseded RETURNING id`,
      [r.captureIds, r.decision, r.comment, r.reviewer]);
    await audit(tx, r.reviewer, 'capture.review', `captures:${r.captureIds.length}`, { decision: r.decision, captures: done.rows.map((c: { id: string }) => c.id) });
    return done.rowCount ?? 0;
  });
}
