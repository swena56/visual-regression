import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { SDK_PACKAGE } from '../scripts/sdkPackage.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import { withTx, type Db, type Tx } from '../db/index.js';
import { audit, ValidationError } from '../services/references.js';
import { compileSteps, extractRunBody, readScript } from '../scripts/builder.js';
import { MAX_TABLE_CHARS, ScenarioTableSchema, splitKey, type ScenarioTable } from '../../shared/table.js';
import { CheckpointKeySchema, expandGroups, groupsUsed, ScenarioStepsSchema, type Step } from '../../shared/steps.js';
import { renameCheckpoints, renameInCode, renameInSteps } from '../services/checkpoints.js';
import { withDefaults } from './schemas.js';
import { addPages, coveredPages } from '../services/pages.js';
import { MAX_PAGES } from '../../shared/pages.js';


/** Script paths are relative to SCRIPTS_DIR and must stay inside it. */
export function resolveScriptPath(scriptsDir: string, rel: string): string {
  if (!/\.(mjs|js)$/.test(rel)) throw new ValidationError('script must be a .mjs or .js file');
  const full = path.resolve(scriptsDir, rel);
  if (!full.startsWith(path.resolve(scriptsDir) + path.sep)) throw new ValidationError('script path escapes SCRIPTS_DIR');
  return full;
}

const uuid = z.string().uuid();
const reviewer = (req: FastifyRequest) => req.actor;
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

async function writeAtomic(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, file);
}

/**
 * Writes a script and its history entry together. The scenario row is locked first so two saves
 * cannot both claim the same revision number.
 */
export async function saveScript(
  db: Db,
  config: Config,
  scenario: { id: string; script_path: string },
  /** The new script, or a function that makes it once the scenario is locked. */
  source: string | (() => Promise<string>),
  actor: string,
  comment: string,
  extra?: (tx: Tx) => Promise<void>,
): Promise<{ revision: number; mode: 'visual' | 'code' }> {
  const file = resolveScriptPath(config.scriptsDir, scenario.script_path);
  return withTx(db, async (tx) => {
    await tx.query('SELECT id FROM scenarios WHERE id = $1 FOR UPDATE', [scenario.id]);
    const content = typeof source === 'string' ? source : await source();
    const mode = readScript(content).mode;
    if (extra) await extra(tx);
    const next = await tx.query<{ n: number }>(
      'SELECT COALESCE(MAX(revision), 0) + 1 AS n FROM script_revisions WHERE scenario_id = $1', [scenario.id]);
    const revision = next.rows[0].n;
    await tx.query(
      `INSERT INTO script_revisions (scenario_id, revision, mode, content, sha256, actor, comment)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [scenario.id, revision, mode, content, sha(content), actor, comment]);
    await writeAtomic(file, content);
    await audit(tx, actor, 'scenario.script.save', scenario.id, { revision, mode });
    return { revision, mode };
  });
}

export function registerScenarioRoutes(app: FastifyInstance, deps: { db: Db; config: Config }): void {
  const { db, config } = deps;

  const loadScenario = async (id: string) => {
    uuid.parse(id);
    const res = await db.query<{ id: string; project_id: string; script_path: string; name: string; data: ScenarioTable | null }>(
      'SELECT id, project_id, script_path, name, data FROM scenarios WHERE id = $1', [id]);
    if (!res.rows[0]) throw Object.assign(new Error('not found'), { statusCode: 404 });
    return res.rows[0];
  };

  // Pages the project already captures, so the "Add pages" form can say what it will skip.
  app.get('/api/projects/:id/pages', async (req) => coveredPages(db, config, uuid.parse((req.params as { id: string }).id)));

  // One scenario per page plus a first run of them, or nothing at all when any entry has a problem.
  app.post('/api/projects/:id/pages', async (req, reply) => {
    const id = uuid.parse((req.params as { id: string }).id);
    const selector = z.string().trim().min(1).max(500);
    const body = z.object({
      pages: z.array(z.object({ path: z.string().max(4000), name: z.string().max(500).optional() })).min(1).max(MAX_PAGES),
      viewports: z.array(z.string().min(1)).min(1).max(20).transform((v) => [...new Set(v)]),
      fullPage: z.boolean().default(true),
      profile: z.string().min(1).max(80).optional(),
      startGroup: z.string().min(1).max(80).optional(),
      hide: z.array(selector).max(20).default([]),
      environment: z.string().min(1),
    }).parse(req.body);
    const result = await addPages(db, config, id, body, req.actor);
    if (!result) throw Object.assign(new Error('not found'), { statusCode: 404 });
    reply.code(result.created.length ? 201 : 200);
    return result;
  });

  app.get('/api/scenarios/:id/script', async (req) => {
    const s = await loadScenario((req.params as { id: string }).id);
    const file = resolveScriptPath(config.scriptsDir, s.script_path);
    const content = await readFile(file, 'utf8');
    const reading = readScript(content);
    return { scriptPath: s.script_path, content, table: s.data, ...reading };
  });

  // Hand-written save (code mode). The body becomes the new revision; a visual script saved here
  // becomes custom code, which the response reports.
  app.put('/api/scenarios/:id/script', async (req) => {
    const s = await loadScenario((req.params as { id: string }).id);
    const body = z.object({ content: z.string().max(512_000), comment: z.string().max(500).default('') }).parse(req.body);
    const result = await saveScript(db, config, s, body.content, reviewer(req), body.comment);
    return { ok: true, ...result };
  });

  // Visual builder save: compiles steps to a script and stores both the steps and the code.
  app.put('/api/scenarios/:id/steps', async (req) => {
    const s = await loadScenario((req.params as { id: string }).id);
    const body = z.object({
      spec: ScenarioStepsSchema, comment: z.string().max(500).default(''),
      /** Checkpoints whose key changed in this save, so that their references follow. */
      renames: z.array(z.object({ from: z.string().min(1).max(200), to: CheckpointKeySchema })).max(200).default([]),
    }).parse(req.body);
    const project = await db.query('SELECT settings FROM projects WHERE id = $1', [s.project_id]);
    const settings = withDefaults(project.rows[0]?.settings);
    for (const v of body.spec.viewports) {
      if (!settings.viewports[v]) throw new ValidationError(`viewport "${v}" is not defined for this project`);
    }
    const content = compileSteps(body.spec, SDK_PACKAGE, settings.stepGroups, s.data?.columns ?? null);
    const keys = new Set(expandGroups(body.spec.steps, settings.stepGroups).steps.flatMap(({ step }) => (step.type === 'capture' ? [step.key] : [])));
    for (const r of body.renames) {
      if (!keys.has(r.to)) throw new ValidationError(`no step captures "${r.to}"`);
      if (keys.has(r.from) && !body.renames.some((o) => o.to === r.from)) throw new ValidationError(`"${r.from}" is still captured by a step, so it was not renamed`);
    }
    const result = await saveScript(db, config, s, content, reviewer(req), body.comment || 'visual builder', async (tx) => {
      await renameCheckpoints(tx, s.id, body.renames, reviewer(req));
      await tx.query(
        'UPDATE scenarios SET name = $2, tags = $3, viewports = $4, updated_at = now() WHERE id = $1',
        [s.id, body.spec.name, body.spec.tags, body.spec.viewports]);
    });
    return { ok: true, ...result };
  });

  // The table of a scenario: it then runs once per row. Null removes it. Steps are compiled again, because custom code gets
  // the row only when there is one.
  app.put('/api/scenarios/:id/table', async (req) => {
    const s = await loadScenario((req.params as { id: string }).id);
    const { table } = z.object({ table: ScenarioTableSchema.nullable() }).parse(req.body);
    if (table && JSON.stringify(table).length > MAX_TABLE_CHARS) throw new ValidationError(`the table is larger than ${MAX_TABLE_CHARS / 1000} KB`);
    const project = await db.query('SELECT settings FROM projects WHERE id = $1', [s.project_id]);
    const groups = withDefaults(project.rows[0]?.settings).stepGroups;
    const save = async (tx: Tx) => {
      await tx.query('UPDATE scenarios SET data = $2, updated_at = now() WHERE id = $1', [s.id, table && JSON.stringify(table)]);
      await audit(tx, reviewer(req), 'scenario.table', s.id, table ? { rows: table.rows.length, columns: table.columns } : { rows: 0 });
    };
    // A script that is missing is reported by its runs. The table can be saved all the same.
    const content = await readFile(resolveScriptPath(config.scriptsDir, s.script_path), 'utf8').catch(() => '');
    const reading = readScript(content);
    if (reading.mode === 'visual') {
      const columns = table?.columns ?? null;
      const problems = [...new Set(expandGroups(reading.spec.steps, groups, columns).problems.map((p) => `step ${p.index + 1}: ${p.message}`))];
      if (problems.length) throw new ValidationError(`the saved steps do not fit this table. ${problems.slice(0, 5).join('; ')}`);
      const next = compileSteps(reading.spec, SDK_PACKAGE, groups, columns);
      if (next !== content) {
        const saved = await saveScript(db, config, s, next, reviewer(req), table ? 'the table changed' : 'the table was removed', save);
        return { table, revision: saved.revision };
      }
    }
    await withTx(db, save);
    return { table, revision: null };
  });

  // Renames a checkpoint in the script and in the library together, so the next run finds its references. The reference
  // only names the checkpoint: all of its viewports, browsers and branches are renamed, and with a table all of its rows.
  app.post('/api/references/:headId/rename', async (req) => {
    const headId = uuid.parse((req.params as { headId: string }).headId);
    const body = z.object({ key: CheckpointKeySchema }).parse(req.body);
    const row = (await db.query<{ key: string; id: string; script_path: string; settings: unknown; data: ScenarioTable | null }>(
      `SELECT d.key, s.id, s.data, s.script_path, p.settings FROM reference_heads h JOIN capture_definitions d ON d.id = h.capture_definition_id
         JOIN scenarios s ON s.id = d.scenario_id JOIN projects p ON p.id = s.project_id WHERE h.id = $1`, [headId])).rows[0];
    if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 });
    // The step has one name for all rows. The new name may be given with or without the row in front.
    const old = splitKey(row.key, row.data);
    const key = old.row && body.key.startsWith(`${old.row}.`) ? body.key.slice(old.row.length + 1) : body.key;
    if (old.key === key) return { key: row.key, revision: null };
    const content = await readFile(resolveScriptPath(config.scriptsDir, row.script_path), 'utf8').catch(() => {
      throw new ValidationError(`the script ${row.script_path} cannot be read, so the checkpoint cannot be renamed`);
    });
    const reading = readScript(content);
    let next: string | null;
    if (reading.mode === 'visual') {
      const groups = withDefaults(row.settings).stepGroups;
      const spec = renameInSteps(reading.spec, groups, old.key, key);
      next = spec && compileSteps(ScenarioStepsSchema.parse(spec), SDK_PACKAGE, groups, row.data?.columns ?? null);
    } else next = renameInCode(content, old.key, key);
    const rename = (tx: Tx) => renameCheckpoints(tx, row.id, [{ from: old.key, to: key }], reviewer(req));
    const named = old.row ? `${old.row}.${key}` : key;
    if (next === null) {
      await withTx(db, rename);
      return { key: named, revision: null };
    }
    const saved = await saveScript(db, config, row, next, reviewer(req), `renamed checkpoint "${old.key}" to "${key}"`, rename);
    return { key: named, revision: saved.revision };
  });

  // Preview the generated code without saving anything.
  app.post('/api/scenarios/:id/steps/compile', async (req) => {
    const s = await loadScenario((req.params as { id: string }).id);
    const body = z.object({ spec: ScenarioStepsSchema }).parse(req.body);
    const project = await db.query('SELECT settings FROM projects WHERE id = $1', [s.project_id]);
    const settings = withDefaults(project.rows[0]?.settings);
    return { content: compileSteps(body.spec, SDK_PACKAGE, settings.stepGroups, s.data?.columns ?? null) };
  });

  // Turns a custom-code script back into a builder spec with its run() body as one custom JavaScript
  // step. Nothing is saved: the builder shows the spec as unsaved changes.
  app.post('/api/scenarios/:id/steps/from-code', async (req) => {
    const s = await loadScenario((req.params as { id: string }).id);
    const row = await db.query<{ tags: string[]; viewports: string[] }>('SELECT tags, viewports FROM scenarios WHERE id = $1', [s.id]);
    const content = await readFile(resolveScriptPath(config.scriptsDir, s.script_path), 'utf8');
    const reading = readScript(content);
    if (reading.mode === 'visual') throw new ValidationError('this script is already a builder script');
    const extracted = extractRunBody(content);
    if ('error' in extracted) throw new ValidationError(`cannot keep this code in the builder: ${extracted.error}. Edit it in the Code tab instead.`);
    const spec = ScenarioStepsSchema.parse({
      name: s.name,
      tags: row.rows[0]?.tags ?? [],
      viewports: row.rows[0]?.viewports?.length ? row.rows[0].viewports : ['desktop'],
      steps: [{ type: 'customJs', code: extracted.code, note: 'code kept from the custom-code script' }],
    });
    return { spec };
  });

  app.get('/api/scenarios/:id/revisions', async (req) => {
    const s = await loadScenario((req.params as { id: string }).id);
    const res = await db.query(
      `SELECT revision, mode, sha256, actor, comment, created_at FROM script_revisions
        WHERE scenario_id = $1 ORDER BY revision DESC`, [s.id]);
    return res.rows;
  });

  app.get('/api/scenarios/:id/revisions/:rev', async (req) => {
    const { id, rev } = req.params as { id: string; rev: string };
    const s = await loadScenario(id);
    const res = await db.query(
      'SELECT revision, mode, content, sha256, actor, comment, created_at FROM script_revisions WHERE scenario_id = $1 AND revision = $2',
      [s.id, Number(rev)]);
    if (!res.rows[0]) throw Object.assign(new Error('revision not found'), { statusCode: 404 });
    return res.rows[0];
  });

  // Restoring appends a new revision with the old content; history is never rewritten.
  app.post('/api/scenarios/:id/revisions/:rev/restore', async (req) => {
    const { id, rev } = req.params as { id: string; rev: string };
    const s = await loadScenario(id);
    const old = await db.query<{ content: string }>(
      'SELECT content FROM script_revisions WHERE scenario_id = $1 AND revision = $2', [s.id, Number(rev)]);
    if (!old.rows[0]) throw Object.assign(new Error('revision not found'), { statusCode: 404 });
    const result = await saveScript(db, config, s, old.rows[0].content, reviewer(req), `restored revision ${rev}`);
    return { ok: true, ...result };
  });
}

/**
 * Recompiles every builder scenario in a project that links to a step group, so the scripts run the
 * group's current steps. Each changed script becomes a new revision. Scenarios that no longer compile
 * (for example a checkpoint key now used twice) are left unchanged and reported.
 */
export async function recompileGroupUsers(
  db: Db, config: Config, projectId: string, group: string, groups: Record<string, readonly Step[]>, actor: string,
): Promise<{ updated: string[]; failed: { scenario: string; message: string }[] }> {
  const rows = await db.query<{ id: string; name: string; script_path: string; data: ScenarioTable | null }>(
    'SELECT id, name, script_path, data FROM scenarios WHERE project_id = $1 ORDER BY name', [projectId]);
  const updated: string[] = [];
  const failed: { scenario: string; message: string }[] = [];
  for (const row of rows.rows) {
    let content: string;
    let file: string;
    try {
      file = resolveScriptPath(config.scriptsDir, row.script_path);
      content = await readFile(file, 'utf8');
    } catch { continue; }
    const reading = readScript(content);
    if (reading.mode !== 'visual' || !groupsUsed(reading.spec.steps).includes(group)) continue;
    try {
      const next = compileSteps(reading.spec, SDK_PACKAGE, groups, row.data?.columns ?? null);
      if (next === content) continue;
      await saveScript(db, config, row, next, actor, `step group "${group}" updated`);
      updated.push(row.name);
    } catch (err) {
      const message = err instanceof z.ZodError ? err.issues.map((i) => i.message).join('; ') : (err as Error).message;
      failed.push({ scenario: row.name, message });
    }
  }
  return { updated, failed };
}

/** Builder scenarios in a project that link to a step group. */
export async function groupUsers(db: Db, config: Config, projectId: string, group: string): Promise<string[]> {
  const rows = await db.query<{ name: string; script_path: string }>('SELECT name, script_path FROM scenarios WHERE project_id = $1', [projectId]);
  const users: string[] = [];
  for (const row of rows.rows) {
    try {
      const reading = readScript(await readFile(resolveScriptPath(config.scriptsDir, row.script_path), 'utf8'));
      if (reading.mode === 'visual' && groupsUsed(reading.spec.steps).includes(group)) users.push(row.name);
    } catch { /* missing or unreadable script: not a user */ }
  }
  return users;
}
