import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import { withTx, type Db, type Tx } from '../db/index.js';
import { audit, ValidationError } from '../services/references.js';
import { compileSteps, readScript } from '../scripts/builder.js';
import { ScenarioStepsSchema } from '../../shared/steps.js';
import { withDefaults } from './schemas.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const SDK_PATH = path.resolve(here, '../../../sdk/index.js');

/** Relative import from a script to the SDK, so scripts keep working wherever SCRIPTS_DIR is. */
export function sdkImportFor(scriptFile: string): string {
  let rel = path.relative(path.dirname(scriptFile), SDK_PATH).split(path.sep).join('/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

/** Script paths are relative to SCRIPTS_DIR and must stay inside it. */
export function resolveScriptPath(scriptsDir: string, rel: string): string {
  if (!/\.(mjs|js)$/.test(rel)) throw new ValidationError('script must be a .mjs or .js file');
  const full = path.resolve(scriptsDir, rel);
  if (!full.startsWith(path.resolve(scriptsDir) + path.sep)) throw new ValidationError('script path escapes SCRIPTS_DIR');
  return full;
}

const uuid = z.string().uuid();
const reviewer = (req: FastifyRequest) => {
  const v = req.headers['x-reviewer'];
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : 'anonymous';
};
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
  content: string,
  actor: string,
  comment: string,
  extra?: (tx: Tx) => Promise<void>,
): Promise<{ revision: number; mode: 'visual' | 'code' }> {
  const file = resolveScriptPath(config.scriptsDir, scenario.script_path);
  const mode = readScript(content).mode;
  return withTx(db, async (tx) => {
    await tx.query('SELECT id FROM scenarios WHERE id = $1 FOR UPDATE', [scenario.id]);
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
    const res = await db.query<{ id: string; project_id: string; script_path: string; name: string }>(
      'SELECT id, project_id, script_path, name FROM scenarios WHERE id = $1', [id]);
    if (!res.rows[0]) throw Object.assign(new Error('not found'), { statusCode: 404 });
    return res.rows[0];
  };

  app.get('/api/scenarios/:id/script', async (req) => {
    const s = await loadScenario((req.params as { id: string }).id);
    const file = resolveScriptPath(config.scriptsDir, s.script_path);
    const content = await readFile(file, 'utf8');
    const reading = readScript(content);
    return { scriptPath: s.script_path, content, ...reading };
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
    const body = z.object({ spec: ScenarioStepsSchema, comment: z.string().max(500).default('') }).parse(req.body);
    const project = await db.query('SELECT settings FROM projects WHERE id = $1', [s.project_id]);
    const settings = withDefaults(project.rows[0]?.settings);
    for (const v of body.spec.viewports) {
      if (!settings.viewports[v]) throw new ValidationError(`viewport "${v}" is not defined for this project`);
    }
    const file = resolveScriptPath(config.scriptsDir, s.script_path);
    const content = compileSteps(body.spec, sdkImportFor(file));
    const result = await saveScript(db, config, s, content, reviewer(req), body.comment || 'visual builder', async (tx) => {
      await tx.query(
        'UPDATE scenarios SET name = $2, tags = $3, viewports = $4, updated_at = now() WHERE id = $1',
        [s.id, body.spec.name, body.spec.tags, body.spec.viewports]);
    });
    return { ok: true, ...result };
  });

  // Preview the generated code without saving anything.
  app.post('/api/scenarios/:id/steps/compile', async (req) => {
    const s = await loadScenario((req.params as { id: string }).id);
    const body = z.object({ spec: ScenarioStepsSchema }).parse(req.body);
    const file = resolveScriptPath(config.scriptsDir, s.script_path);
    return { content: compileSteps(body.spec, sdkImportFor(file)) };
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
