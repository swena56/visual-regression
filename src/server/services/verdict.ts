import type { Db } from '../db/index.js';

/**
 * - `pending`:    the run is still queued or running.
 * - `incomplete`: the run ended without checking everything it set out to check, so it proves nothing.
 * - `fail`:       everything ran, and something needs attention.
 * - `pass`:       everything ran, at least one capture was taken, and every capture passed.
 */
export type Verdict = 'pending' | 'incomplete' | 'fail' | 'pass';

export interface RunVerdict {
  verdict: Verdict;
  /** Why the verdict is not `pass`, in plain words. */
  reasons: string[];
  captureCounts: Record<string, number>;
  itemCounts: Record<string, number>;
  failedItems: { scenario: string; viewport: string; status: string; error: string | null }[];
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
  const captures = (await db.query<{ status: string; n: number }>(
    'SELECT status, count(*)::int AS n FROM captures WHERE run_id = $1 GROUP BY status ORDER BY status', [runId])).rows;
  const items = (await db.query<{ scenario: string; viewport: string; status: string; error: string | null }>(
    `SELECT s.name AS scenario, i.viewport, i.status, i.error
       FROM run_items i JOIN scenarios s ON s.id = i.scenario_id
      WHERE i.run_id = $1 ORDER BY s.name, i.viewport`, [runId])).rows;

  const itemCounts: Record<string, number> = {};
  for (const i of items) itemCounts[i.status] = (itemCounts[i.status] ?? 0) + 1;
  const base = {
    captureCounts: Object.fromEntries(captures.map((c) => [c.status, c.n])),
    itemCounts,
    failedItems: items.filter((i) => i.status === 'script_failure' || i.status === 'infra_failure'),
  };
  if (run.status === 'queued' || run.status === 'running') return { verdict: 'pending', reasons: ['the run has not finished'], ...base };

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

  return { verdict: gaps.length ? 'incomplete' : problems.length ? 'fail' : 'pass', reasons: [...gaps, ...problems], ...base };
}
