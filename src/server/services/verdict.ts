import { groupFailures, type CauseKind, type Evidence } from '../../shared/causes.js';
import { FAILED_STATUSES, isFailed, isTerminal } from '../../shared/execution.js';
import type { Severity } from '../../shared/explanation.js';
import type { Db } from '../db/index.js';
import { ITEM_NAME } from './runs.js';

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
  /** What several of the failed scenario runs have in common, largest group first. One with a cause of its own is only in `failedItems`. */
  causes: { kind: CauseKind; text: string; items: { scenario: string; viewport: string }[] }[];
  /** Approved references this run should have captured and did not. */
  missingReferences: MissingReference[];
  /** Changes nobody has decided on, the most severe first. At most 50; `captureCounts` has the total. */
  changes: ChangedCapture[];
  /** Captures that do not decide this run, because their checkpoint was set aside when they were taken. */
  setAside: AsideCapture[];
  /** Scenario runs that failed or were unstable at first, and passed when they were repeated. */
  passedOnRetry: { scenario: string; viewport: string; retry: number }[];
}

export interface AsideCapture { captureId: string; scenario: string; key: string; viewport: string; status: string; reason: string; until: string; by: string }

export interface ChangedCapture {
  captureId: string; scenario: string; key: string; viewport: string; mismatchPct: number | null;
  /** Null when the page behind the reference is not known, so the change cannot be explained. */
  severity: Severity | null; component: string | null; summary: string | null;
}

export interface MissingReference { headId: string; scenario: string; key: string; viewport: string }

/**
 * Approved references of the scenarios in each run that it did not capture, for example because a capture step or a
 * screen size was removed. Left out: retired references, viewports the run was not asked for, other browsers,
 * references first approved after the run was created, and scenario runs that failed or never finished, which are
 * reported on their own. Of a scenario that ran for some rows of its table only, just those rows are expected. A run of a branch expects that branch's own references, and the default branch's for
 * everything the branch has neither approved nor retired itself.
 */
async function missingReferences(db: Db, runIds: string[]): Promise<(MissingReference & { runId: string })[]> {
  return (await db.query<MissingReference & { runId: string }>(
    `SELECT r.id AS "runId", h.id AS "headId", s.name AS scenario, d.key, h.viewport
       FROM runs r
       JOIN scenarios s ON s.id IN (SELECT scenario_id FROM run_items WHERE run_id = r.id)
       JOIN capture_definitions d ON d.scenario_id = s.id
       JOIN reference_heads h ON h.capture_definition_id = d.id AND h.branch IN ('', r.baseline_branch)
      WHERE r.id = ANY($1) AND h.current_revision > 0 AND h.retired_at IS NULL
        AND (h.branch = r.baseline_branch OR NOT EXISTS (
          SELECT 1 FROM reference_heads o WHERE o.capture_definition_id = d.id AND o.viewport = h.viewport AND o.browser_key = h.browser_key
             AND o.branch = r.baseline_branch AND (o.current_revision > 0 OR o.retired_at IS NOT NULL)))
        AND (r.requested_viewports IS NULL OR h.viewport = ANY(r.requested_viewports))
        AND h.browser_key IN (SELECT browser_key FROM run_items WHERE run_id = r.id)
        AND EXISTS (SELECT 1 FROM reference_revisions v WHERE v.head_id = h.id AND v.revision = 1 AND v.created_at <= r.created_at)
        AND NOT EXISTS (SELECT 1 FROM captures c WHERE c.run_id = r.id AND c.capture_definition_id = d.id
                           AND c.viewport = h.viewport AND c.browser_key = h.browser_key AND NOT c.superseded)
        AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = r.id AND i.scenario_id = s.id
                           AND i.viewport = h.viewport AND i.status <> 'done' AND NOT i.superseded AND i.row_key IN ('', split_part(d.key, '.', 1)))
        AND (r.partial_scenarios IS NULL OR s.id <> ALL(r.partial_scenarios)
             OR EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = r.id AND i.scenario_id = s.id AND i.row_key = split_part(d.key, '.', 1)))
      ORDER BY s.name, d.key, h.viewport`, [runIds])).rows;
}

/** The parts of the diagnostics that tell causes apart. All of them can be megabytes. */
const CLUES = `jsonb_build_object('pageErrors', i.diagnostics->'pageErrors', 'failedRequests', i.diagnostics->'failedRequests', 'pageHttpErrors', i.diagnostics->'pageHttpErrors')`;

function sharedCauses(items: { id: string; scenario: string; viewport: string; status: string; error: string | null; diagnostics: Evidence['diagnostics'] }[]): RunVerdict['causes'] {
  const byId = new Map(items.map((i) => [i.id, i]));
  return groupFailures(items.map((i) => ({ id: i.id, failed: isFailed(i.status), status: i.status, error: i.error, diagnostics: i.diagnostics }))).filter((c) => c.items.length > 1)
    .map((c) => ({ kind: c.kind, text: c.text, items: c.items.map((id) => byId.get(id)!).map(({ scenario, viewport }) => ({ scenario, viewport })) }));
}

/** What most of a run's failures have in common, for a short message. Null when nothing is shared. */
export async function mainCause(db: Db, runId: string): Promise<{ text: string; count: number } | null> {
  const c = (await runVerdict(db, runId))?.causes[0];
  return c ? { text: c.text, count: c.items.length } : null;
}

/**
 * Decides whether a run passed. Counted in the database over the whole run, so the answer never depends on how
 * many captures a client pages through. Anything not known to be good counts against the run: a status added
 * later fails it until this function says otherwise. Returns null when the run does not exist.
 */
export async function runVerdict(db: Db, runId: string): Promise<RunVerdict | null> {
  const run = (await db.query<{ status: string; cancel_requested: boolean; replaced_by: string | null }>(
    'SELECT status, cancel_requested, replaced_by FROM runs WHERE id = $1', [runId])).rows[0];
  if (!run) return null;
  const captures = (await db.query<{ status: string; n: number; px: string; counted: number }>(
    'SELECT status, count(*)::int AS n, count(*) FILTER (WHERE aside IS NULL)::int AS counted, COALESCE(sum(mismatch_pixels), 0) AS px FROM captures WHERE run_id = $1 AND NOT superseded GROUP BY status ORDER BY status', [runId])).rows;
  const items = (await db.query<{ id: string; scenario: string; viewport: string; status: string; error: string | null; retry: number; clean: boolean; diagnostics: Evidence['diagnostics'] }>(
    `SELECT i.id, ${CLUES} AS diagnostics, ${ITEM_NAME} AS scenario, i.viewport, i.status, i.error, i.retry,
            NOT EXISTS (SELECT 1 FROM captures c WHERE c.run_item_id = i.id AND c.status <> 'passed') AS clean
       FROM run_items i JOIN scenarios s ON s.id = i.scenario_id
      WHERE i.run_id = $1 AND NOT i.superseded ORDER BY s.name, i.row_key, i.viewport`, [runId])).rows;

  const changes = (await db.query<ChangedCapture>(
    `SELECT c.id AS "captureId", s.name AS scenario, d.key, c.viewport, c.mismatch_pct AS "mismatchPct", c.severity, c.component,
            (c.explanation->'changes'->0->>'element') || ': ' || (c.explanation->'changes'->0->>'detail') AS summary
       FROM captures c JOIN capture_definitions d ON d.id = c.capture_definition_id JOIN scenarios s ON s.id = d.scenario_id
      WHERE c.run_id = $1 AND c.status = 'visual_change' AND c.review_status = 'pending' AND c.aside IS NULL AND NOT c.superseded
      ORDER BY array_position(ARRAY['high', 'medium', 'low'], c.severity) NULLS LAST, c.mismatch_pct DESC, s.name, d.key, c.viewport LIMIT 50`, [runId])).rows;

  const setAside = (await db.query<AsideCapture>(
    `SELECT c.id AS "captureId", s.name AS scenario, d.key, c.viewport, c.status, c.aside->>'reason' AS reason, c.aside->>'until' AS until, c.aside->>'by' AS by
       FROM captures c JOIN capture_definitions d ON d.id = c.capture_definition_id JOIN scenarios s ON s.id = d.scenario_id
      WHERE c.run_id = $1 AND c.aside IS NOT NULL AND NOT c.superseded ORDER BY s.name, d.key, c.viewport`, [runId])).rows;

  const itemCounts: Record<string, number> = {};
  for (const i of items) itemCounts[i.status] = (itemCounts[i.status] ?? 0) + 1;
  const base = {
    captureCounts: Object.fromEntries(captures.map((c) => [c.status, c.n])),
    mismatchPixels: captures.reduce((sum, c) => sum + Number(c.px), 0),
    itemCounts,
    failedItems: items.filter((i) => isFailed(i.status)).map(({ scenario, viewport, status, error }) => ({ scenario, viewport, status, error })),
    causes: sharedCauses(items),
    changes,
    setAside,
    passedOnRetry: items.filter((i) => i.retry > 0 && i.status === 'done' && i.clean).map(({ scenario, viewport, retry }) => ({ scenario, viewport, retry })),
  };
  if (run.status === 'queued' || run.status === 'running') {
    return { verdict: 'pending', reasons: ['the run has not finished'], ...base, missingReferences: [] };
  }
  if (run.replaced_by) return { verdict: 'incomplete', reasons: ['replaced by a run for a newer commit'], ...base, missingReferences: [] };
  const missing = (await missingReferences(db, [runId])).map(({ runId: _run, ...m }) => m);

  const problems = [
    ...captures.filter((c) => c.status !== 'passed' && c.counted > 0).map((c) => `${c.counted} capture(s): ${c.status}`),
    ...Object.entries(itemCounts).filter(([s]) => isFailed(s)).map(([s, n]) => `${n} scenario run(s): ${s}`),
  ];
  const unfinished = items.filter((i) => !isTerminal(i.status) || i.status === 'cancelled').length;
  const gaps: string[] = [];
  if (run.status !== 'completed' || run.cancel_requested) gaps.push('the run was cancelled');
  if (unfinished > 0) gaps.push(`${unfinished} of ${items.length} scenario run(s) did not finish`);
  // A failed script explains a run without captures; otherwise an empty run checked nothing.
  if (captures.length === 0 && base.failedItems.length === 0) gaps.push('the run took no captures');
  else if (base.failedItems.length === 0 && captures.every((c) => c.counted === 0)) gaps.push('every page it captured is set aside');
  if (missing.length > 0) gaps.push(`${missing.length} approved page(s) were not captured`);

  return { verdict: gaps.length ? 'incomplete' : problems.length ? 'fail' : 'pass', reasons: [...gaps, ...problems], ...base, missingReferences: missing };
}

/** How a run stands, for lists. `passed` also covers changes a reviewer has since promoted, as on commit statuses.
 * `reviewed` has been decided on, but keeps a difference that was approved or rejected and not promoted. */
export type Outcome = 'queued' | 'running' | 'cancelled' | 'failed' | 'incomplete' | 'needs_review' | 'reviewed' | 'passed';
export interface RunOutcome {
  outcome: Outcome;
  /** Captures that differ from their reference, have none or never settled, and that nobody has decided on. */
  toReview: number;
  /** The same, but approved or rejected without being promoted: the next run finds the difference again. */
  notPromoted: number;
  /** Scenario runs whose script or browser failed. */
  failed: number;
  /** Approved pages the run did not capture. */
  missing: number;
  /** Captures left out of all this, because their checkpoint was set aside. */
  setAside: number;
}

/** The outcome of several runs at once. Like the verdict, a run only passes when nothing speaks against it. */
export async function runOutcomes(db: Db, runIds: string[]): Promise<Map<string, RunOutcome>> {
  if (!runIds.length) return new Map();
  const rows = (await db.query<{ id: string; status: string; cancel_requested: boolean; captures: number; to_review: number; not_promoted: number; aside: number; items: number; done: number; failed: number }>(
    `SELECT r.id, r.status, r.cancel_requested, c.captures, c.to_review, c.not_promoted, c.aside, i.items, i.done, i.failed
       FROM runs r,
            LATERAL (SELECT count(*) FILTER (WHERE aside IS NULL)::int AS captures, count(*) FILTER (WHERE aside IS NOT NULL)::int AS aside,
                            count(*) FILTER (WHERE status <> 'passed' AND review_status = 'pending' AND aside IS NULL)::int AS to_review,
                            count(*) FILTER (WHERE status <> 'passed' AND review_status IN ('approved', 'rejected') AND aside IS NULL)::int AS not_promoted
                       FROM captures WHERE run_id = r.id AND NOT superseded) c,
            LATERAL (SELECT count(*)::int AS items, count(*) FILTER (WHERE status = 'done')::int AS done,
                            count(*) FILTER (WHERE status = ANY($2))::int AS failed
                       FROM run_items WHERE run_id = r.id AND NOT superseded) i
      WHERE r.id = ANY($1)`, [runIds, FAILED_STATUSES])).rows;
  const missing = new Map<string, number>();
  for (const m of await missingReferences(db, rows.filter((r) => r.status === 'completed').map((r) => r.id))) {
    missing.set(m.runId, (missing.get(m.runId) ?? 0) + 1);
  }
  return new Map(rows.map((r) => {
    const absent = missing.get(r.id) ?? 0;
    const outcome: Outcome = r.cancel_requested || r.status === 'cancelled' ? 'cancelled'
      : r.status === 'queued' || r.status === 'running' ? r.status
      : r.failed > 0 ? 'failed'
      : absent > 0 || r.done < r.items || r.captures === 0 ? 'incomplete'
      : r.to_review > 0 ? 'needs_review' : r.not_promoted > 0 ? 'reviewed' : 'passed';
    return [r.id, { outcome, toReview: r.to_review, notPromoted: r.not_promoted, failed: r.failed, missing: absent, setAside: r.aside }];
  }));
}
