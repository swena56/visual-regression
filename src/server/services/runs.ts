import type { Db, Tx } from '../db/index.js';
import type { ProjectSettingsT } from '../routes/schemas.js';
import { audit, ValidationError } from './references.js';

/** Any query-capable handle: the pool or a transaction client. */
export type Queryable = { query: (...args: any[]) => any };

export interface RunRequest {
  projectId: string;
  settings: ProjectSettingsT;
  environment: string;
  scenarioIds?: string[];
  tags?: string[];
  viewports?: string[];
  priority: number;
  requestedBy: string;
  browserKey: string;
  git?: GitContext;
}

/** Where the tested version came from. With a repository and a commit, the result is reported on that commit. */
export interface GitContext { repository?: string; commit?: string; branch?: string; buildUrl?: string;
  /** The merge base with the default branch, then the commits before it, newest first. */
  baseCommits?: string[];
}

/**
 * Creates a queued run with one item per scenario x viewport. Shared by the API and the scheduler.
 * Call inside a transaction so the run and its items appear together.
 */
export async function createRun(q: Queryable, r: RunRequest): Promise<{ id: string; items: number }> {
  const env = r.settings.environments[r.environment];
  if (!env) throw new ValidationError(`environment "${r.environment}" is not configured for this project`);

  const project = (await q.query('SELECT archived_at FROM projects WHERE id = $1', [r.projectId])).rows[0] as { archived_at: Date | null } | undefined;
  if (project?.archived_at) throw new ValidationError('this project is archived; restore it to run it again');

  const scenarios = (await q.query(
    'SELECT id, viewports, tags FROM scenarios WHERE project_id = $1 AND archived_at IS NULL ORDER BY name, id', [r.projectId])).rows as
    { id: string; viewports: string[]; tags: string[] }[];
  const selected = scenarios
    .filter((s) => !r.scenarioIds || r.scenarioIds.includes(s.id))
    .filter((s) => !r.tags?.length || r.tags.some((t) => s.tags.includes(t)));
  if (selected.length === 0) throw new ValidationError('no scenarios match this run');

  const items: { scenarioId: string; viewport: string }[] = [];
  for (const s of selected) {
    for (const v of s.viewports) {
      if (r.viewports && !r.viewports.includes(v)) continue;
      if (!r.settings.viewports[v]) throw new ValidationError(`viewport "${v}" is not defined for this project`);
      items.push({ scenarioId: s.id, viewport: v });
    }
  }
  if (items.length === 0) throw new ValidationError('no scenario/viewport combinations match this run');

  const run = await q.query(
    `INSERT INTO runs (project_id, environment, base_url, status, requested_by, priority, requested_viewports, repository, commit_sha, branch, build_url,
                       baseline_branch, base_commits)
     VALUES ($1, $2, $3, 'queued', $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [r.projectId, r.environment, env.baseUrl, r.requestedBy, r.priority, r.viewports ?? null,
      r.git?.repository ?? null, r.git?.commit ?? null, r.git?.branch ?? null, r.git?.buildUrl ?? null,
      r.git?.branch && r.git.branch !== r.settings.defaultBranch ? r.git.branch : '', r.git?.baseCommits ?? null],
  );
  const runId = run.rows[0].id as string;
  for (const it of items) {
    await q.query(
      `INSERT INTO run_items (run_id, scenario_id, viewport, browser_key, priority, status)
       VALUES ($1, $2, $3, $4, $5, 'queued')`,
      [runId, it.scenarioId, it.viewport, r.browserKey, r.priority],
    );
  }
  await audit(q as Tx | Db, r.requestedBy, 'run.create', runId, { environment: r.environment, items: items.length });
  return { id: runId, items: items.length };
}
