import type { Db } from '../db/index.js';

/**
 * - `pending`:    the run is still queued or running.
 * - `incomplete`: the run ended without checking everything it should have, so it proves nothing.
 * - `fail`:       everything ran, and something needs attention.
 * - `pass`:       everything ran, at least one capture was taken, and every capture passed.
 */
export type Verdict = 'pending' | 'incomplete' | 'fail' | 'pass';

export interface RunVerdict {
  verdict: Verdict;
  /** Why the verdict is not `pass`, in plain words. */
  reasons: string[];
  captureCounts: Record<string, number>;
  /** Changed pixels over all captures, including those within the project's tolerance. */
  mismatchPixels: number;
  itemCounts: Record<string, number>;
  failedItems: { scenario: string; viewport: string; status: string; error: string | null }[];
  /** Approved references this run should have captured and did not. */
  missingReferences: MissingReference[];
}

export interface MissingReference { headId: string; scenario: string; key: string; viewport: string }

/**
 * Approved references of the scenarios in a run that it did not capture, for example because a capture step or a
 * screen size was removed. Left out: retired references, viewports the run was not asked for, other browsers,
 * references first approved after the run was created, and scenario runs that failed or never finished, which are
 * reported on their own. A run of a branch expects that branch's own references, and the default branch's for
 * everything the branch has neither approved nor retired itself.
 */
async function missingReferences(db: Db, runId: string): Promise<MissingReference[]> {
  return (await db.query<MissingReference>(
    `SELECT h.id AS "headId", s.name AS scenario, d.key, h.viewport
       FROM runs r
       JOIN scenarios s ON s.id IN (SELECT scenario_id FROM run_items WHERE run_id = r.id)
       JOIN capture_definitions d ON d.scenario_id = s.id
       JOIN reference_heads h ON h.capture_definition_id = d.id AND h.branch IN ('', r.baseline_branch)
      WHERE r.id = $1 AND h.current_revision > 0 AND h.retired_at IS NULL
        AND (h.branch = r.baseline_branch OR NOT EXISTS (
          SELECT 1 FROM reference_heads o WHERE o.capture_definition_id = d.id AND o.viewport = h.viewport AND o.browser_key = h.browser_key
             AND o.branch = r.baseline_branch AND (o.current_revision > 0 OR o.retired_at IS NOT NULL)))
        AND (r.requested_viewports IS NULL OR h.viewport = ANY(r.requested_viewports))
        AND h.browser_key IN (SELECT browser_key FROM run_items WHERE run_id = r.id)
        AND EXISTS (SELECT 1 FROM reference_revisions v WHERE v.head_id = h.id AND v.revision = 1 AND v.created_at <= r.created_at)
        AND NOT EXISTS (SELECT 1 FROM captures c WHERE c.run_id = r.id AND c.capture_definition_id = d.id
                           AND c.viewport = h.viewport AND c.browser_key = h.browser_key)
        AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = r.id AND i.scenario_id = s.id
                           AND i.viewport = h.viewport AND i.status <> 'done')
      ORDER BY s.name, d.key, h.viewport`, [runId])).rows;
}

/**
 * Decides whether a run passed. Counted in the database over the whole run, so the answer never depends on how
 * many captures a client pages through. Anything not known to be good counts against the run: a status added
 * later fails it until this function says otherwise. Returns null when the run does not exist.
 */
export async function runVerdict(db: Db, runId: string): Promise<RunVerdict | null> {
  const run = (await db.query<{ status: string; cancel_requested: boolean }>(
    'SELECT status, cancel_requested FROM runs WHERE id = $1', [runId])).rows[0];
  if (!run) return null;
  const captures = (await db.query<{ status: string; n: number; px: string }>(
    'SELECT status, count(*)::int AS n, COALESCE(sum(mismatch_pixels), 0) AS px FROM captures WHERE run_id = $1 GROUP BY status ORDER BY status', [runId])).rows;
  const items = (await db.query<{ scenario: string; viewport: string; status: string; error: string | null }>(
    `SELECT s.name AS scenario, i.viewport, i.status, i.error
       FROM run_items i JOIN scenarios s ON s.id = i.scenario_id
      WHERE i.run_id = $1 ORDER BY s.name, i.viewport`, [runId])).rows;

  const itemCounts: Record<string, number> = {};
  for (const i of items) itemCounts[i.status] = (itemCounts[i.status] ?? 0) + 1;
  const base = {
    captureCounts: Object.fromEntries(captures.map((c) => [c.status, c.n])),
    mismatchPixels: captures.reduce((sum, c) => sum + Number(c.px), 0),
    itemCounts,
    failedItems: items.filter((i) => i.status === 'script_failure' || i.status === 'infra_failure'),
  };
  if (run.status === 'queued' || run.status === 'running') {
    return { verdict: 'pending', reasons: ['the run has not finished'], ...base, missingReferences: [] };
  }
  const missing = await missingReferences(db, runId);

  const problems = [
    ...captures.filter((c) => c.status !== 'passed').map((c) => `${c.n} capture(s): ${c.status}`),
    ...Object.entries(itemCounts).filter(([s]) => s === 'script_failure' || s === 'infra_failure').map(([s, n]) => `${n} scenario run(s): ${s}`),
  ];
  const unfinished = items.filter((i) => !['done', 'script_failure', 'infra_failure'].includes(i.status)).length;
  const gaps: string[] = [];
  if (run.status !== 'completed' || run.cancel_requested) gaps.push('the run was cancelled');
  if (unfinished > 0) gaps.push(`${unfinished} of ${items.length} scenario run(s) did not finish`);
  // A failed script explains a run without captures; otherwise an empty run checked nothing.
  if (captures.length === 0 && base.failedItems.length === 0) gaps.push('the run took no captures');
  if (missing.length > 0) gaps.push(`${missing.length} approved page(s) were not captured`);

  return { verdict: gaps.length ? 'incomplete' : problems.length ? 'fail' : 'pass', reasons: [...gaps, ...problems], ...base, missingReferences: missing };
}
