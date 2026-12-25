import { FAILED_STATUSES as FAILED } from '../../shared/execution.js';
import type { ComponentHealth, FlakyCheckpoint, Insights, Week } from '../../shared/insights.js';
import { groupFailures, type Evidence } from '../../shared/causes.js';
import type { Db } from '../db/index.js';

const LIST = 20;
/** Runs looked at for causes, the newest first. */
const CAUSE_RUNS = 200;

/** Groups the failures of each run, then adds up equal causes over the runs. */
async function failures(db: Db, projectId: string, days: number): Promise<Insights['failures']> {
  const rows = (await db.query<Evidence & { runId: string; at: Date; scenario: string }>(
    `WITH bad AS (
       SELECT r.id, r.created_at FROM runs r WHERE r.project_id = $1 AND r.created_at > now() - $2::int * interval '1 day'
          AND EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = r.id AND i.status = ANY($3)) ORDER BY r.created_at DESC LIMIT ${CAUSE_RUNS})
     SELECT i.id, i.status, i.error, i.status = ANY($3) AS failed, b.id AS "runId", b.created_at AS at, s.name AS scenario,
            jsonb_build_object('pageErrors', i.diagnostics->'pageErrors', 'failedRequests', i.diagnostics->'failedRequests', 'pageHttpErrors', i.diagnostics->'pageHttpErrors') AS diagnostics
       FROM bad b JOIN run_items i ON i.run_id = b.id JOIN scenarios s ON s.id = i.scenario_id
      WHERE s.archived_at IS NULL ORDER BY b.created_at DESC, i.id`, [projectId, days, FAILED])).rows;
  const byRun = new Map<string, typeof rows>();
  for (const r of rows) byRun.set(r.runId, [...(byRun.get(r.runId) ?? []), r]);
  const out = new Map<string, Insights['failures'][number]>();
  for (const [runId, items] of byRun) {
    const names = new Map(items.map((i) => [i.id, i.scenario]));
    for (const c of groupFailures(items)) {
      const seen = out.get(c.key) ?? { key: c.key, text: c.text, count: 0, runs: 0, scenarios: [], lastRunId: runId, lastAt: items[0].at.toISOString() };
      seen.count += c.items.length;
      seen.runs++;
      seen.scenarios = [...new Set([...seen.scenarios, ...c.items.map((id) => names.get(id)!)])].sort();
      out.set(c.key, seen);
    }
  }
  return [...out.values()].sort((a, b) => b.count - a.count || (a.lastAt < b.lastAt ? 1 : -1)).slice(0, LIST);
}

/**
 * How a project's checks have done over the last days, counted from what is stored. Runs that retention has deleted are
 * not in it. Archived scenarios are left out throughout.
 */
export async function insights(db: Db, projectId: string, days: number): Promise<Insights> {
  const p = [projectId, days];
  // Every capture of the period, with what later queries need.
  const every = `
    WITH c AS (
      SELECT c.*, r.finished_at AS run_finished, r.created_at AS run_created, r.baseline_branch, d.key, s.id AS sid, s.name AS scenario
        FROM captures c JOIN runs r ON r.id = c.run_id JOIN capture_definitions d ON d.id = c.capture_definition_id JOIN scenarios s ON s.id = d.scenario_id
       WHERE r.project_id = $1 AND s.archived_at IS NULL AND r.created_at > now() - $2::int * interval '1 day'`;
  // What a retry has replaced still tells which checkpoints are unreliable, but nothing about how a run ended.
  const period = `${every} AND NOT c.superseded)`;
  const decision = 'extract(epoch FROM reviewed_at - run_finished)';
  const decided = 'reviewed_at IS NOT NULL AND run_finished IS NOT NULL AND reviewed_at >= run_finished';
  const [weeks, captures, durations, flaky, components, review, waiting, coverage, setAside, causes] = await Promise.all([
    db.query<{ week: string; runs: number }>(
      `SELECT to_char(date_trunc('week', created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS week, count(*)::int AS runs
         FROM runs WHERE project_id = $1 AND created_at > now() - $2::int * interval '1 day' GROUP BY 1 ORDER BY 1 DESC`, p),
    db.query<Omit<Week, 'runs' | 'p50' | 'p95'>>(
      `${period} SELECT to_char(date_trunc('week', run_created AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS week, count(*)::int AS captures,
              count(*) FILTER (WHERE status = 'visual_change')::int AS changed, count(*) FILTER (WHERE status = 'unstable')::int AS unstable,
              count(*) FILTER (WHERE ${decided})::int AS decided,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY ${decision}) FILTER (WHERE ${decided}) AS "toDecision"
         FROM c GROUP BY 1`, p),
    db.query<{ week: string; p50: number; p95: number }>(
      `SELECT to_char(date_trunc('week', r.created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS week,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM i.finished_at - i.started_at)) AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY extract(epoch FROM i.finished_at - i.started_at)) AS p95
         FROM run_items i JOIN runs r ON r.id = i.run_id JOIN scenarios s ON s.id = i.scenario_id
        WHERE r.project_id = $1 AND r.created_at > now() - $2::int * interval '1 day' AND i.status = 'done' AND NOT i.superseded AND s.archived_at IS NULL GROUP BY 1`, p),
    db.query<FlakyCheckpoint>(
      `${every}), seq AS (
         SELECT c.*, lag(status) OVER w AS before, lead(status) OVER w AS after,
                lag(reference_sha256) OVER w AS ref_before, lead(reference_sha256) OVER w AS ref_after,
                lag(stability->>'scriptRevision') OVER w AS script_before, lead(stability->>'scriptRevision') OVER w AS script_after
           FROM c WINDOW w AS (PARTITION BY capture_definition_id, viewport, browser_key, baseline_branch ORDER BY created_at, id)),
       sums AS (
         SELECT sid AS "scenarioId", scenario, key, viewport, browser_key AS browser, count(*)::int AS captures,
                count(*) FILTER (WHERE status = 'unstable')::int AS unstable,
                count(*) FILTER (WHERE status = 'visual_change' AND before = 'passed' AND after = 'passed' AND ref_before = reference_sha256 AND ref_after = reference_sha256
                                   AND script_before = stability->>'scriptRevision' AND script_after = stability->>'scriptRevision')::int AS "cameAndWent",
                count(*) FILTER (WHERE status <> 'unstable' AND (stability->>'attempts')::int > 1)::int AS retried,
                (array_agg(DISTINCT explanation->'changes'->0->>'element') FILTER (WHERE status = 'visual_change' AND before = 'passed' AND after = 'passed' AND ref_before = reference_sha256
                                   AND ref_after = reference_sha256 AND script_before = stability->>'scriptRevision' AND script_after = stability->>'scriptRevision'
                                   AND explanation->'changes'->0 IS NOT NULL))[1:3] AS differed,
                (array_agg(stability->'elements'->0 ORDER BY created_at DESC) FILTER (WHERE jsonb_array_length(COALESCE(stability->'elements', '[]')) > 0))[1] AS e
           FROM seq GROUP BY 1, 2, 3, 4, 5)
       SELECT "scenarioId", scenario, key, viewport, browser, captures, unstable, "cameAndWent", retried, e->>'element' AS element, e->>'selector' AS selector, COALESCE(differed, '{}') AS differed
         FROM sums WHERE unstable + "cameAndWent" + retried > 0
        ORDER BY (unstable + "cameAndWent")::float8 / captures DESC, retried DESC, scenario, key, viewport LIMIT ${LIST}`, p),
    db.query<ComponentHealth>(
      `${period} SELECT component, count(*)::int AS changes, count(DISTINCT (capture_definition_id, viewport))::int AS checkpoints,
              count(*) FILTER (WHERE severity = 'high')::int AS high, count(*) FILTER (WHERE review_status = 'promoted')::int AS promoted,
              count(*) FILTER (WHERE review_status = 'rejected')::int AS rejected, count(*) FILTER (WHERE review_status = 'pending')::int AS pending
         FROM c WHERE status = 'visual_change' AND component IS NOT NULL GROUP BY 1 ORDER BY changes DESC, component LIMIT ${LIST}`, p),
    db.query<{ decided: number; median: number | null; p90: number | null }>(
      `${period} SELECT count(*)::int AS decided, percentile_cont(0.5) WITHIN GROUP (ORDER BY ${decision}) AS median,
              percentile_cont(0.9) WITHIN GROUP (ORDER BY ${decision}) AS p90 FROM c WHERE ${decided}`, p),
    // Only the latest result of a checkpoint waits for someone; older ones have been replaced.
    db.query<{ waiting: number; oldest: Date | null }>(
      `${period}, latest AS (SELECT DISTINCT ON (baseline_branch, capture_definition_id, viewport, browser_key) status, review_status, run_finished, aside
                               FROM c ORDER BY baseline_branch, capture_definition_id, viewport, browser_key, created_at DESC, id DESC)
       SELECT count(*)::int AS waiting, min(run_finished) AS oldest FROM latest
        WHERE review_status = 'pending' AND aside IS NULL AND status IN ('visual_change', 'missing_reference', 'unstable')`, p),
    db.query<Insights['coverage']>(
      `${period}, points AS (SELECT DISTINCT capture_definition_id, viewport, browser_key FROM c WHERE baseline_branch = '')
       SELECT (SELECT count(*)::int FROM scenarios WHERE project_id = $1 AND archived_at IS NULL) AS scenarios,
              (SELECT count(DISTINCT i.scenario_id)::int FROM run_items i JOIN runs r ON r.id = i.run_id JOIN scenarios s ON s.id = i.scenario_id
                WHERE r.project_id = $1 AND s.archived_at IS NULL AND i.started_at IS NOT NULL AND r.created_at > now() - $2::int * interval '1 day') AS "scenariosRun",
              (SELECT count(*)::int FROM points) AS checkpoints,
              (SELECT count(*)::int FROM points x JOIN reference_heads h ON h.capture_definition_id = x.capture_definition_id AND h.viewport = x.viewport
                  AND h.browser_key = x.browser_key AND h.branch = '' AND h.current_revision > 0 AND h.retired_at IS NULL) AS "withReference",
              (SELECT count(*)::int FROM ignored_areas a JOIN capture_definitions d ON d.id = a.capture_definition_id JOIN scenarios s ON s.id = d.scenario_id
                WHERE s.project_id = $1 AND s.archived_at IS NULL) AS "ignoredAreas"`, p),
    db.query<Insights['setAside'][number]>(
      `SELECT s.id AS "scenarioId", s.name AS scenario, d.key, d.aside_reason AS reason, d.aside_until::text AS until, d.aside_by AS by
         FROM capture_definitions d JOIN scenarios s ON s.id = d.scenario_id
        WHERE s.project_id = $1 AND s.archived_at IS NULL AND d.aside_until >= (now() AT TIME ZONE 'UTC')::date ORDER BY d.aside_until, s.name, d.key`, [projectId]),
    failures(db, projectId, days),
  ]);
  const ofWeek = new Map(captures.rows.map((r) => [r.week, r]));
  const took = new Map(durations.rows.map((r) => [r.week, r]));
  return {
    days,
    weeks: weeks.rows.map((w) => ({
      ...w, captures: 0, changed: 0, unstable: 0, decided: 0, toDecision: null, ...ofWeek.get(w.week), p50: took.get(w.week)?.p50 ?? null, p95: took.get(w.week)?.p95 ?? null,
    })),
    flaky: flaky.rows, components: components.rows, failures: causes,
    review: { ...review.rows[0], waiting: waiting.rows[0].waiting, oldestWaiting: waiting.rows[0].oldest?.toISOString() ?? null },
    coverage: coverage.rows[0], setAside: setAside.rows,
  };
}
