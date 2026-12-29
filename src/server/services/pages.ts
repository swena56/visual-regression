import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config.js';
import { withTx, type Db } from '../db/index.js';
import { checkPages, type CheckedPage, type PageEntry } from '../../shared/pages.js';
import type { Step } from '../../shared/steps.js';
import { fillRow, rowNames, rowValues, type ScenarioTable } from '../../shared/table.js';
import { resolveScriptPath } from '../routes/scenarios.js';
import { withDefaults } from '../routes/schemas.js';
import { compileSteps, readScript } from '../scripts/builder.js';
import { SDK_PACKAGE } from '../scripts/sdkPackage.js';
import { audit, ValidationError } from './references.js';
import { checkStartGroup } from './startGroup.js';
import { createRun, type Queryable } from './runs.js';

export interface AddPagesInput {
  pages: PageEntry[];
  viewports: string[];
  fullPage: boolean;
  /** Sign-in profile to use before opening each page. */
  profile?: string;
  /** Step group that runs before each page is opened. */
  startGroup?: string;
  /** Selectors painted over in every capture. */
  hide: string[];
  /** Where the first run goes. */
  environment: string;
}

export interface AddPagesResult {
  created: { id: string; name: string; path: string }[];
  skipped: { path: string; scenario: string }[];
  runId: string | null;
}

/** Some lines cannot be used. Nothing was created. */
export class PageListError extends ValidationError {
  constructor(public readonly pages: CheckedPage[]) {
    super(pages.flatMap((p, i) => (p.problem ? [`entry ${i + 1} (${p.path || 'empty'}): ${p.problem}`] : [])).slice(0, 3).join('; '));
  }
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');

/**
 * Pages the project already captures: a builder scenario opens the page and takes a checkpoint before doing
 * anything else there. Hand-written scripts are not analysed, so their pages are not listed.
 */
export async function coveredPages(q: Queryable, config: Config, projectId: string): Promise<{ path: string; scenario: string }[]> {
  const scenarios = (await q.query('SELECT name, script_path, data FROM scenarios WHERE project_id = $1 AND archived_at IS NULL ORDER BY name, id', [projectId])).rows as
    { name: string; script_path: string; data: ScenarioTable | null }[];
  const out = new Map<string, string>();
  for (const s of scenarios) {
    const content = await readFile(resolveScriptPath(config.scriptsDir, s.script_path), 'utf8').catch(() => '');
    const script = readScript(content);
    if (script.mode !== 'visual') continue;
    let open: string | null = null;
    for (const step of script.spec.steps.filter((x) => !x.disabled)) {
      if (step.type === 'navigate') open = step.url.replace(/^\{\{baseUrl\}\}/, '') || '/';
      else if (step.type === 'capture') {
        // An element capture shows part of the page, so the page itself still counts as missing.
        for (const at of open && !step.element ? (s.data ? rowNames(s.data).map((r) => fillRow(open!, rowValues(s.data!, r)!)) : [open]) : []) if (!out.has(at)) out.set(at, s.name);
      } else if (!['wait', 'waitForReady', 'waitForSelector', 'waitForState', 'mask', 'assertVisible', 'assertText', 'assertUrl'].includes(step.type)) open = null;
    }
  }
  return [...out].map(([p, scenario]) => ({ path: p, scenario }));
}

/**
 * Creates one builder scenario per page and starts a run of just those scenarios. All or nothing: rows and the run
 * are one transaction, and script files written for it are removed again if anything fails.
 */
export async function addPages(db: Db, config: Config, projectId: string, input: AddPagesInput, actor: string): Promise<AddPagesResult | null> {
  const written: string[] = [];
  try {
    return await withTx(db, async (tx) => {
      // The lock makes a double submit wait, then find its pages already covered.
      const project = (await tx.query('SELECT name, settings FROM projects WHERE id = $1 FOR UPDATE', [projectId])).rows[0];
      if (!project) return null;
      const settings = withDefaults(project.settings);
      if (!settings.environments[input.environment]) throw new ValidationError(`environment "${input.environment}" is not configured for this project`);
      for (const v of input.viewports) {
        if (!settings.viewports[v]) throw new ValidationError(`viewport "${v}" is not defined for this project`);
      }
      if (input.profile && !settings.authProfiles[input.profile]) throw new ValidationError(`there is no sign-in profile named "${input.profile}"`);
      if (input.startGroup) checkStartGroup(settings, input.startGroup);
      const pages = checkPages(input.pages, Object.values(settings.environments).map((e) => e.baseUrl));
      if (pages.some((p) => p.problem)) throw new PageListError(pages);

      const covered = new Map((await coveredPages(tx, config, projectId)).map((c) => [c.path, c.scenario]));
      const skipped = pages.filter((p) => covered.has(p.path)).map((p) => ({ path: p.path, scenario: covered.get(p.path)! }));
      const created: AddPagesResult['created'] = [];
      // Script files of all projects share one folder, so each project gets its own subfolder here.
      const folder = `${slug(project.name) || 'project'}-${projectId.slice(0, 8)}`;
      for (const page of pages.filter((p) => !covered.has(p.path))) {
        const base = slug(page.name) || 'page';
        const steps: Step[] = [
          ...(input.profile ? [{ type: 'authenticate' as const, profile: input.profile }] : []),
          { type: 'navigate', url: page.path },
          { type: 'waitForReady', waitFor: [] },
          { type: 'capture', key: base, fullPage: input.fullPage, mask: input.hide },
        ];
        const content = compileSteps({ name: page.name, tags: [], viewports: input.viewports, steps }, SDK_PACKAGE);
        const scriptPath = await writeNew(config.scriptsDir, folder, base, content, written);
        const id = (await tx.query(
          'INSERT INTO scenarios (project_id, name, script_path, viewports, start_group) VALUES ($1, $2, $3, $4, $5) RETURNING id',
          [projectId, page.name, scriptPath, input.viewports, input.startGroup ?? null])).rows[0].id as string;
        await tx.query(
          `INSERT INTO script_revisions (scenario_id, revision, mode, content, sha256, actor, comment) VALUES ($1, 1, 'visual', $2, $3, $4, 'added with Add pages')`,
          [id, content, createHash('sha256').update(content, 'utf8').digest('hex'), actor]);
        await audit(tx, actor, 'scenario.create', id, { scriptPath, page: page.path });
        created.push({ id, name: page.name, path: page.path });
      }
      const run = created.length === 0 ? null : await createRun(tx, {
        projectId, settings, environment: input.environment, scenarioIds: created.map((c) => c.id), priority: 0,
        requestedBy: actor, browserKey: config.browserKey,
      });
      return { created, skipped, runId: run?.id ?? null };
    });
  } catch (err) {
    for (const f of written) await rm(f, { force: true });
    throw err;
  }
}

/** Writes a script under the first free name (home.mjs, home-2.mjs, ...). Never overwrites a file. */
async function writeNew(scriptsDir: string, folder: string, base: string, content: string, written: string[]): Promise<string> {
  for (let n = 1; n <= 1000; n++) {
    const rel = `${folder}/${base}${n === 1 ? '' : `-${n}`}.mjs`;
    const file = resolveScriptPath(scriptsDir, rel);
    await mkdir(path.dirname(file), { recursive: true });
    try {
      await writeFile(file, content, { flag: 'wx' });
      written.push(file);
      return rel;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
  throw new ValidationError(`no free script file name for "${base}"`);
}
