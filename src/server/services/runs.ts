import { FAILED_STATUSES } from '../../shared/execution.js';
import type { Db, Tx } from '../db/index.js';
import { rowNames, rowsTagged, type ScenarioTable } from '../../shared/table.js';
import type { ProjectSettingsT } from '../routes/schemas.js';
import { appendEvents } from './events.js';
import { hostAllowed, testDataRequest } from './executionPolicy.js';
import { audit, ConflictError, ValidationError } from './references.js';

/** Any query-capable handle: the pool or a transaction client. */
export type Queryable = { query: (...args: any[]) => any };

/** SQL for what a scenario run is called: the scenario `s`, and the row of its table that the item `i` ran. */
export const ITEM_NAME = `s.name || CASE WHEN i.row_key = '' THEN '' ELSE ' / ' || i.row_key END`;

export interface RunRequest {
  projectId: string;
  settings: ProjectSettingsT;
  environment: string;
  scenarioIds?: string[];
  /** Scenarios with one of these tags, and of other scenarios the rows of their table that have one. */
  tags?: string[];
  viewports?: string[];
  priority: number;
  requestedBy: string;
  browserKey: string;
  git?: GitContext;
  /** Tested instead of the environment's address, such as a preview deployment. Its host must be one of the project's preview hosts. */
  baseUrl?: string;
  /** Chosen by the caller. The same key again returns the run it started before instead of a second one. */
  idempotencyKey?: string;
}

/** Where the tested version came from. With a repository and a commit, the result is reported on that commit. */
export interface GitContext { repository?: string; commit?: string; branch?: string; buildUrl?: string;
  pullRequest?: { number: number; url?: string };
  /** The merge base with the default branch, then the commits before it, newest first. */
  baseCommits?: string[];
}

/** Checks an address given for one run. The run sends it sign-in details and secret variables, so the project has to name its host. */
function previewAddress(settings: Pick<ProjectSettingsT, 'previewHosts'>, address: string): string {
  if (!/^https?:\/\//i.test(address) || !URL.canParse(address)) throw new ValidationError('the preview address must be a full web address that starts with http:// or https://');
  const u = new URL(address);
  if (u.username || u.password || u.search || u.hash) throw new ValidationError('give the preview address without a user name, query or fragment');
  if (!hostAllowed(u.hostname, settings.previewHosts)) {
    throw new ValidationError(`${u.hostname} is not one of the project's preview hosts; add it in the project settings, because runs send sign-in details and secret variables there`);
  }
  return `${u.origin}${u.pathname}`.replace(/\/+$/, '');
}

/**
 * Creates a queued run with one item per scenario x viewport, and per row where the scenario has a table. Shared by the API and the scheduler.
 * Call inside a transaction so the run and its items appear together.
 */
export async function createRun(q: Queryable, r: RunRequest): Promise<{ id: string; items: number; existing?: boolean }> {
  const list = (v?: string[]) => (v?.length ? [...new Set(v)].sort() : null);
  const selection = JSON.stringify([list(r.scenarioIds), list(r.tags), list(r.viewports)]);
  const preview = r.baseUrl === undefined ? null : previewAddress(r.settings, r.baseUrl);
  if (r.idempotencyKey) {
    // Held until the transaction ends, so of two identical requests at once the second one waits and then finds the run.
    await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`${r.projectId}:${r.idempotencyKey}`]);
    const before = (await q.query(
      `SELECT id, environment, base_url, selection, commit_sha, (SELECT count(*)::int FROM run_items WHERE run_id = runs.id AND retry = 0) AS items
         FROM runs WHERE project_id = $1 AND idempotency_key = $2`, [r.projectId, r.idempotencyKey])).rows[0] as
      { id: string; environment: string; base_url: string; selection: string | null; commit_sha: string | null; items: number } | undefined;
    if (before) {
      if (before.environment !== r.environment || (preview !== null && before.base_url !== preview) || before.selection !== selection || before.commit_sha !== (r.git?.commit ?? null)) {
        throw new ConflictError('this Idempotency-Key was used for a different run', { runId: before.id });
      }
      return { id: before.id, items: before.items, existing: true };
    }
  }
  const env = r.settings.environments[r.environment];
  if (!env) throw new ValidationError(`environment "${r.environment}" is not configured for this project`);
  const baseUrl = preview ?? env.baseUrl;

  const project = (await q.query('SELECT archived_at FROM projects WHERE id = $1', [r.projectId])).rows[0] as { archived_at: Date | null } | undefined;
  if (project?.archived_at) throw new ValidationError('this project is archived; restore it to run it again');

  const scenarios = (await q.query(
    'SELECT id, viewports, tags, data FROM scenarios WHERE project_id = $1 AND archived_at IS NULL ORDER BY name, id', [r.projectId])).rows as
    { id: string; viewports: string[]; tags: string[]; data: ScenarioTable | null }[];
  const selected = scenarios.filter((s) => !r.scenarioIds || r.scenarioIds.includes(s.id)).flatMap((s) => {
    const all = s.data ? rowNames(s.data) : [''];
    if (!r.tags?.length || r.tags.some((t) => s.tags.includes(t))) return [{ ...s, rows: all, partial: false }];
    const rows = s.data ? rowsTagged(s.data, r.tags) : [];
    return rows.length ? [{ ...s, rows, partial: rows.length < all.length }] : [];
  });
  if (selected.length === 0) throw new ValidationError('no scenarios match this run');

  const items: { scenarioId: string; viewport: string; row: string }[] = [];
  for (const s of selected) {
    for (const v of s.viewports) {
      if (r.viewports && !r.viewports.includes(v)) continue;
      if (!r.settings.viewports[v]) throw new ValidationError(`viewport "${v}" is not defined for this project`);
      for (const row of s.rows) items.push({ scenarioId: s.id, viewport: v, row });
    }
  }
  if (items.length === 0) throw new ValidationError('no scenario/viewport combinations match this run');

  // Fails here with the reason, rather than in every scenario.
  testDataRequest(r.settings, baseUrl, {});
  const sideBranch = r.git?.branch && r.git.branch !== r.settings.defaultBranch ? r.git.branch : '';
  const partial = selected.filter((s) => s.partial).map((s) => s.id);
  const run = await q.query(
    `INSERT INTO runs (project_id, environment, base_url, status, requested_by, priority, requested_viewports, repository, commit_sha, branch, build_url,
                       baseline_branch, base_commits, selection, idempotency_key, pull_request, partial_scenarios)
     VALUES ($1, $2, $3, 'queued', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING id`,
    [r.projectId, r.environment, baseUrl, r.requestedBy, r.priority, r.viewports ?? null,
      r.git?.repository ?? null, r.git?.commit ?? null, r.git?.branch ?? null, r.git?.buildUrl ?? null,
      sideBranch, r.git?.baseCommits ?? null, selection, r.idempotencyKey ?? null, r.git?.pullRequest ? JSON.stringify(r.git.pullRequest) : null, partial.length ? partial : null],
  );
  const runId = run.rows[0].id as string;
  await q.query(
    `INSERT INTO run_items (run_id, scenario_id, viewport, row_key, browser_key, priority, status)
     SELECT $1, x.scenario, x.viewport, x.row_key, $2, $3, 'queued' FROM unnest($4::uuid[], $5::text[], $6::text[]) AS x (scenario, viewport, row_key)`,
    [runId, r.browserKey, r.priority, items.map((i) => i.scenarioId), items.map((i) => i.viewport), items.map((i) => i.row)],
  );
  await appendEvents(q, runId, {}, [{ kind: 'state', text: 'queued' }]);
  await audit(q as Tx | Db, r.requestedBy, 'run.create', runId, { environment: r.environment, items: items.length, ...(preview === null ? {} : { baseUrl }) });
  // On the default branch every commit keeps its own result.
  if (sideBranch && r.git?.commit && r.settings.replaceOutdatedRuns) {
    const outdated = (await q.query(
      `SELECT id FROM runs WHERE project_id = $1 AND environment = $2 AND branch = $3 AND repository IS NOT DISTINCT FROM $4 AND commit_sha <> $5
          AND selection = $6 AND id <> $7 AND status IN ('queued', 'running') AND NOT cancel_requested ORDER BY id`,
      [r.projectId, r.environment, sideBranch, r.git.repository ?? null, r.git.commit, selection, runId])).rows as { id: string }[];
    for (const o of outdated) await cancelRun(q as Tx, o.id, r.requestedBy, runId);
  }
  return { id: runId, items: items.length };
}

/** Stops a run. Items being worked on end within a second; their worker then closes the run. */
export async function cancelRun(tx: Tx, runId: string, actor: string, replacedBy: string | null = null): Promise<void> {
  const r = await tx.query(
    `UPDATE runs SET cancel_requested = true, replaced_by = $2 WHERE id = $1 AND status IN ('queued', 'running') RETURNING id`, [runId, replacedBy]);
  if (!r.rows[0]) {
    if (replacedBy) return;
    throw new ValidationError('run is not active');
  }
  await tx.query(
    `UPDATE run_items SET status = 'cancelled', error = $2, finished_at = now() WHERE run_id = $1 AND status = 'queued'`,
    [runId, replacedBy ? 'replaced by a run for a newer commit' : 'cancelled before start']);
  await tx.query(
    `UPDATE runs r SET status = 'cancelled', finished_at = now()
      WHERE r.id = $1 AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = r.id AND i.status = 'running')`, [runId]);
  await appendEvents(tx, runId, {}, [{ kind: 'state', text: replacedBy ? 'cancelled: a run for a newer commit replaces it' : `cancelling, asked by ${actor}` }]);
  await audit(tx, actor, 'run.cancel', runId, replacedBy ? { replacedBy } : {});
}

const MAX_RETRIES = 5;

/**
 * Repeats the scenario runs that failed or had a capture that never settled. Their earlier results stay, but no longer count.
 * A visual change alone is not repeated: if it went away the second time, that would hide an unreliable page.
 * Returns null when there is no such run.
 */
export async function retryRun(tx: Tx, runId: string, actor: string): Promise<{ items: number } | null> {
  const run = (await tx.query<{ status: string; archived_at: Date | null }>(
    'SELECT r.status, p.archived_at FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.id = $1 FOR UPDATE OF r', [runId])).rows[0];
  if (!run) return null;
  if (run.archived_at) throw new ValidationError('this project is archived; restore it to run it again');
  if (run.status !== 'completed') throw new ValidationError(run.status === 'cancelled' ? 'a cancelled run cannot be continued; start a new one' : 'the run has not finished yet');
  const again = (await tx.query<{ id: string; retry: number }>(
    `SELECT i.id, i.retry FROM run_items i JOIN scenarios s ON s.id = i.scenario_id
      WHERE i.run_id = $1 AND NOT i.superseded AND s.archived_at IS NULL
        AND (i.status = ANY($2)
             OR EXISTS (SELECT 1 FROM captures c WHERE c.run_item_id = i.id AND c.status = 'unstable' AND c.aside IS NULL)) FOR UPDATE OF i`, [runId, FAILED_STATUSES])).rows;
  if (!again.length) throw new ValidationError('nothing in this run failed or was unstable');
  const ids = again.filter((i) => i.retry < MAX_RETRIES).map((i) => i.id);
  if (!ids.length) throw new ValidationError(`this was repeated ${MAX_RETRIES} times already; look at why it fails`);
  await tx.query(
    `INSERT INTO run_items (run_id, scenario_id, viewport, row_key, browser_key, priority, status, retry)
     SELECT run_id, scenario_id, viewport, row_key, browser_key, priority, 'queued', retry + 1 FROM run_items WHERE id = ANY($1)`, [ids]);
  await tx.query('UPDATE run_items SET superseded = true WHERE id = ANY($1)', [ids]);
  await tx.query('UPDATE captures SET superseded = true WHERE run_item_id = ANY($1)', [ids]);
  // Whoever was told about the first result is told about the new one.
  await tx.query(
    `UPDATE runs SET status = 'queued', finished_at = NULL, notify_checked = false, status_due = true, status_attempts = 0, status_next_at = NULL WHERE id = $1`, [runId]);
  await appendEvents(tx, runId, {}, [{ kind: 'retry', text: `${ids.length} scenario run(s) that failed or never settled start again, asked by ${actor}` }]);
  await audit(tx, actor, 'run.retry', runId, { items: ids.length });
  return { items: ids.length };
}
