import { createHash } from 'node:crypto';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import { parseNewSettings, withDefaults } from '../routes/schemas.js';
import { resolveScriptPath } from '../routes/scenarios.js';
import { compileStart, revisionOf } from '../scripts/builder.js';
import { ScenarioTableSchema } from '../../shared/table.js';
import { SDK_PACKAGE } from '../scripts/sdkPackage.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { ValidationError } from './references.js';
import { checkStartGroup } from './startGroup.js';

export const BUNDLE_FORMAT = 'vr-project';
export const BUNDLE_VERSION = 1;

const Bundle = z.object({
  format: z.literal(BUNDLE_FORMAT),
  version: z.literal(BUNDLE_VERSION),
  project: z.object({ name: z.string().trim().min(1).max(120), settings: z.record(z.string(), z.unknown()) }),
  scenarios: z.array(z.object({
    name: z.string().min(1).max(200),
    scriptPath: z.string().min(1).max(500),
    tags: z.array(z.string().max(80)).max(50).default([]),
    viewports: z.array(z.string().min(1)).min(1).max(20),
    script: z.string().max(2_000_000),
    startGroup: z.string().min(1).max(80).nullish(),
    /** The scenario's table. An older server ignores it, and then runs the scenario once. */
    data: ScenarioTableSchema.nullish(),
    captures: z.array(z.string().min(1).max(200)).max(20_000).default([]),
    ignoredAreas: z.array(z.object({
      key: z.string().min(1).max(200), viewport: z.string().min(1), reason: z.string().max(300).default(''),
      x: z.number().int().min(0), y: z.number().int().min(0), width: z.number().int().min(1), height: z.number().int().min(1),
    })).max(5000).default([]),
    limits: z.array(z.object({
      key: z.string().min(1).max(200), maxMismatchPct: z.number().min(0).max(100).nullable(), colorThreshold: z.number().min(0).max(1).nullable(), reason: z.string().max(300).default(''),
    })).max(20_000).default([]),
    references: z.array(z.object({
      key: z.string().min(1).max(200),
      viewport: z.string().min(1),
      browserKey: z.string().min(1),
      imageBase64: z.string().min(1),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
    })).max(20_000).default([]),
  })).max(500),
});
export type ProjectBundle = z.infer<typeof Bundle>;

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

/**
 * Exports a project as one JSON document: settings, scripts, capture keys and the current reference images.
 * Sign-in profiles (and their encrypted passwords) are never exported; re-create them after an import.
 * Environment variable values can hold secrets, so by default only their names are exported (with empty
 * values) for the importer to fill in; pass includeEnvValues to copy the values as stored.
 */
export async function exportProject(
  db: Db, store: ArtifactStore, config: Config, projectId: string, opts: { includeEnvValues?: boolean } = {},
): Promise<ProjectBundle | null> {
  const p = await db.query('SELECT name, settings FROM projects WHERE id = $1', [projectId]);
  if (!p.rows[0]) return null;
  const settings = withDefaults(p.rows[0].settings);
  const scenarios = (await db.query(
    'SELECT id, name, script_path, tags, viewports, start_group, data FROM scenarios WHERE project_id = $1 AND archived_at IS NULL ORDER BY name, id', [projectId])).rows;
  const out: ProjectBundle['scenarios'] = [];
  for (const s of scenarios) {
    const file = resolveScriptPath(config.scriptsDir, s.script_path);
    const script = await readFile(file, 'utf8');
    const caps = (await db.query(
      `SELECT d.key, h.viewport, h.browser_key, h.current_sha256
       FROM capture_definitions d
       LEFT JOIN reference_heads h ON h.capture_definition_id = d.id AND h.branch = '' AND h.current_sha256 IS NOT NULL AND h.retired_at IS NULL
       WHERE d.scenario_id = $1 ORDER BY d.key, h.viewport, h.browser_key`, [s.id])).rows;
    const references: ProjectBundle['scenarios'][number]['references'] = [];
    for (const c of caps) {
      if (!c.current_sha256) continue;
      const bytes = await store.read(c.current_sha256);
      references.push({ key: c.key, viewport: c.viewport, browserKey: c.browser_key, imageBase64: bytes.toString('base64'), sha256: c.current_sha256 });
    }
    const ignoredAreas = (await db.query(
      `SELECT d.key, a.viewport, a.reason, a.x, a.y, a.width, a.height FROM ignored_areas a JOIN capture_definitions d ON d.id = a.capture_definition_id
        WHERE d.scenario_id = $1 ORDER BY d.key, a.viewport, a.created_at, a.id`, [s.id])).rows;
    const limits = (await db.query(
      `SELECT key, max_mismatch_pct AS "maxMismatchPct", color_threshold AS "colorThreshold", COALESCE(limits_reason, '') AS reason FROM capture_definitions
        WHERE scenario_id = $1 AND (max_mismatch_pct IS NOT NULL OR color_threshold IS NOT NULL) ORDER BY key`, [s.id])).rows;
    out.push({
      name: s.name, scriptPath: s.script_path, tags: s.tags, viewports: s.viewports, script, startGroup: s.start_group, ...(s.data ? { data: s.data } : {}),
      captures: [...new Set(caps.map((c) => c.key))], ignoredAreas, limits, references,
    });
  }
  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    project: {
      name: p.rows[0].name,
      settings: {
        ...settings,
        authProfiles: {},
        // Secret variables are left out like passwords; set them again after an import.
        secretEnv: {},
        env: opts.includeEnvValues ? settings.env : Object.fromEntries(Object.keys(settings.env).map((k) => [k, ''])),
      },
    },
    scenarios: out,
  };
}

/**
 * Creates a project from a bundle. Scripts are written first and removed again if anything fails; the database
 * rows are one transaction. Reference images are imported as first revisions, attributed to the importer.
 */
export async function importProject(
  db: Db, store: ArtifactStore, config: Config, bundleInput: unknown, actor: string,
): Promise<{ id: string; scenarios: number; references: number }> {
  const bundle = Bundle.parse(bundleInput);
  const settings = parseNewSettings({ ...bundle.project.settings, authProfiles: {}, secretEnv: {} });
  for (const s of bundle.scenarios) {
    for (const v of s.viewports) {
      if (!settings.viewports[v]) throw new ValidationError(`scenario "${s.name}" uses viewport "${v}", which the project does not define`);
    }
  }
  for (const s of bundle.scenarios) if (s.startGroup) checkStartGroup(settings, s.startGroup);
  const paths = new Set<string>();
  for (const s of bundle.scenarios) {
    if (paths.has(s.scriptPath)) throw new ValidationError(`two scenarios use the script ${s.scriptPath}`);
    paths.add(s.scriptPath);
  }
  const dup = await db.query('SELECT 1 FROM projects WHERE name = $1', [bundle.project.name]);
  if (dup.rowCount) throw new ValidationError(`a project named "${bundle.project.name}" already exists`);

  const written: string[] = [];
  try {
    for (const s of bundle.scenarios) {
      const file = resolveScriptPath(config.scriptsDir, s.scriptPath);
      if (await access(file).then(() => true, () => false)) {
        throw new ValidationError(`a script already exists at ${s.scriptPath}; rename it or remove it first`);
      }
      await mkdir(path.dirname(file), { recursive: true });
      // Older files import the SDK by a relative path that may not fit the new location; use the package name.
      const script = s.script.replace(/from "([^"]*sdk\/index\.js)"/, `from "${SDK_PACKAGE}"`);
      await writeFile(file, script, { flag: 'wx' });
      written.push(file);
    }
    let references = 0;
    const id = await withTx(db, async (tx) => {
      const p = await tx.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id', [bundle.project.name, JSON.stringify(settings)]);
      const projectId = p.rows[0].id as string;
      for (const s of bundle.scenarios) {
        const file = resolveScriptPath(config.scriptsDir, s.scriptPath);
        // Same identity the executor uses: the hash of the script bytes that actually run.
        const scriptRevision = revisionOf(await readFile(file), s.startGroup ? compileStart(settings.stepGroups[s.startGroup]) : undefined);
        const sc = await tx.query(
          'INSERT INTO scenarios (project_id, name, script_path, tags, viewports, start_group, data) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
          [projectId, s.name, s.scriptPath, s.tags, s.viewports, s.startGroup ?? null, s.data ? JSON.stringify(s.data) : null]);
        const defs = new Map<string, string>();
        for (const key of s.captures) {
          const d = await tx.query('INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, $2) RETURNING id', [sc.rows[0].id, key]);
          defs.set(key, d.rows[0].id);
        }
        for (const a of s.ignoredAreas) {
          const defId = defs.get(a.key);
          if (!defId) throw new ValidationError(`the ignored area of "${a.key}" has no matching capture in scenario "${s.name}"`);
          await tx.query(
            `INSERT INTO ignored_areas (capture_definition_id, viewport, x, y, width, height, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [defId, a.viewport, a.x, a.y, a.width, a.height, a.reason, actor]);
        }
        for (const l of s.limits) {
          if (!defs.has(l.key)) throw new ValidationError(`the limits of "${l.key}" have no matching capture in scenario "${s.name}"`);
          await tx.query('UPDATE capture_definitions SET max_mismatch_pct = $2, color_threshold = $3, limits_reason = $4, limits_by = $5 WHERE id = $1',
            [defs.get(l.key), l.maxMismatchPct, l.colorThreshold, l.reason, actor]);
        }
        for (const ref of s.references) {
          const defId = defs.get(ref.key);
          if (!defId) throw new ValidationError(`reference "${ref.key}" has no matching capture in scenario "${s.name}"`);
          const bytes = Buffer.from(ref.imageBase64, 'base64');
          if (sha256(bytes) !== ref.sha256) throw new ValidationError(`image for "${ref.key}" does not match its checksum`);
          const stored = await store.put(bytes);
          await tx.query(
            `INSERT INTO artifacts (sha256, size_bytes, mime) VALUES ($1, $2, 'image/png') ON CONFLICT (sha256) DO NOTHING`,
            [stored.sha256, stored.sizeBytes]);
          const head = await tx.query(
            `INSERT INTO reference_heads (capture_definition_id, viewport, browser_key, current_revision, current_sha256)
             VALUES ($1, $2, $3, 1, $4) RETURNING id`,
            [defId, ref.viewport, ref.browserKey, stored.sha256]);
          await tx.query(
            `INSERT INTO reference_revisions (head_id, revision, kind, sha256, previous_revision, previous_sha256,
                                              reviewer, comment, browser_key, viewport, script_revision)
             VALUES ($1, 1, 'promote', $2, 0, NULL, $3, 'imported from an export bundle', $4, $5, $6)`,
            [head.rows[0].id, stored.sha256, actor, ref.browserKey, ref.viewport, scriptRevision]);
          references++;
        }
      }
      await tx.query(
        `INSERT INTO audit_events (actor, action, target, details) VALUES ($1, 'project.import', $2, $3)`,
        [actor, projectId, JSON.stringify({ scenarios: bundle.scenarios.length, references })]);
      return projectId;
    });
    return { id, scenarios: bundle.scenarios.length, references };
  } catch (err) {
    for (const f of written) await rm(f, { force: true });
    throw err;
  }
}
