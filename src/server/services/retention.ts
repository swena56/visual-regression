import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { audit } from './references.js';

export interface RetentionPlan {
  runs: { id: string; project: string; finishedAt: string }[];
  artifacts: { sha256: string; sizeBytes: number }[];
  bytes: number;
}

/**
 * Finished runs older than their project's retentionDays are deleted, except runs that are the source of a
 * promoted reference: that provenance stays. Artifacts nothing references any more are removed too, but only
 * when they are over a day old, so an in-flight capture is never swept.
 */
export async function planRetention(db: Db): Promise<RetentionPlan> {
  const runs = await db.query<{ id: string; name: string; finished_at: Date }>(
    `SELECT r.id, p.name, r.finished_at
     FROM runs r JOIN projects p ON p.id = r.project_id
     WHERE r.status IN ('completed', 'cancelled') AND r.finished_at IS NOT NULL
       AND p.settings->>'retentionDays' IS NOT NULL
       AND r.finished_at < now() - ((p.settings->>'retentionDays')::int * interval '1 day')
       AND NOT EXISTS (SELECT 1 FROM reference_revisions rr WHERE rr.source_run_id = r.id)
     ORDER BY r.finished_at`,
  );
  const artifacts = await db.query<{ sha256: string; size_bytes: string }>(
    `SELECT a.sha256, a.size_bytes FROM artifacts a
     WHERE a.created_at < now() - interval '1 day'
       AND NOT EXISTS (SELECT 1 FROM captures c WHERE a.sha256 IN (c.current_sha256, c.reference_sha256, c.diff_sha256, c.snapshot_sha256))
       AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.failure_sha256 = a.sha256)
       AND NOT EXISTS (SELECT 1 FROM reference_revisions rr WHERE rr.sha256 = a.sha256 OR rr.previous_sha256 = a.sha256)
       AND NOT EXISTS (SELECT 1 FROM reference_heads h WHERE h.current_sha256 = a.sha256)`,
  );
  // Artifacts that will be orphaned by deleting the planned runs are counted too, so the preview is exact.
  const deletedRunIds = runs.rows.map((r) => r.id);
  const orphaned = deletedRunIds.length === 0 ? [] : (await db.query<{ sha256: string; size_bytes: string }>(
    `SELECT DISTINCT a.sha256, a.size_bytes FROM artifacts a
     WHERE a.created_at < now() - interval '1 day'
       AND a.sha256 IN (SELECT c.current_sha256 FROM captures c WHERE c.run_id = ANY($1)
                        UNION SELECT c.reference_sha256 FROM captures c WHERE c.run_id = ANY($1)
                        UNION SELECT c.diff_sha256 FROM captures c WHERE c.run_id = ANY($1)
                        UNION SELECT c.snapshot_sha256 FROM captures c WHERE c.run_id = ANY($1)
                        UNION SELECT i.failure_sha256 FROM run_items i WHERE i.run_id = ANY($1))
       AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.failure_sha256 = a.sha256 AND i.run_id <> ALL($1))
       AND NOT EXISTS (SELECT 1 FROM captures c WHERE a.sha256 IN (c.current_sha256, c.reference_sha256, c.diff_sha256, c.snapshot_sha256) AND c.run_id <> ALL($1))
       AND NOT EXISTS (SELECT 1 FROM reference_revisions rr WHERE rr.sha256 = a.sha256 OR rr.previous_sha256 = a.sha256)
       AND NOT EXISTS (SELECT 1 FROM reference_heads h WHERE h.current_sha256 = a.sha256)`,
    [deletedRunIds])).rows;
  const seen = new Map<string, number>();
  for (const a of [...artifacts.rows, ...orphaned]) seen.set(a.sha256, Number(a.size_bytes));
  const list = [...seen].map(([sha256, sizeBytes]) => ({ sha256, sizeBytes }));
  return {
    runs: runs.rows.map((r) => ({ id: r.id, project: r.name, finishedAt: new Date(r.finished_at).toISOString() })),
    artifacts: list,
    bytes: list.reduce((n, a) => n + a.sizeBytes, 0),
  };
}

export async function applyRetention(db: Db, store: ArtifactStore, actor: string): Promise<RetentionPlan> {
  const plan = await planRetention(db);
  await withTx(db, async (tx) => {
    if (plan.runs.length) {
      await tx.query('DELETE FROM runs WHERE id = ANY($1)', [plan.runs.map((r) => r.id)]);
    }
    // Only artifacts that are still unreferenced at delete time; re-check in the same transaction.
    if (plan.artifacts.length) {
      await tx.query(
        `DELETE FROM artifacts a WHERE a.sha256 = ANY($1)
           AND NOT EXISTS (SELECT 1 FROM captures c WHERE a.sha256 IN (c.current_sha256, c.reference_sha256, c.diff_sha256, c.snapshot_sha256))
       AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.failure_sha256 = a.sha256)
           AND NOT EXISTS (SELECT 1 FROM reference_revisions rr WHERE rr.sha256 = a.sha256 OR rr.previous_sha256 = a.sha256)
           AND NOT EXISTS (SELECT 1 FROM reference_heads h WHERE h.current_sha256 = a.sha256)`,
        [plan.artifacts.map((a) => a.sha256)],
      );
    }
    await audit(tx, actor, 'retention.apply', 'retention', { runs: plan.runs.length, artifacts: plan.artifacts.length, bytes: plan.bytes });
  });
  // Files go after the rows commit; a file left behind is harmless and the next pass removes it from the plan.
  for (const a of plan.artifacts) {
    if (!(await db.query('SELECT 1 FROM artifacts WHERE sha256 = $1', [a.sha256])).rowCount) {
      await store.delete(a.sha256);
    }
  }
  // Thumbnails of objects deleted by older versions (before delete removed them) are swept here.
  await store.pruneThumbs();
  return plan;
}
