import { readdir, readFile, rename, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { AuthProfileSchema, ProjectSettings, withDefaults, type AuthProfile } from './schemas.js';
import { encryptSecret } from '../security/secrets.js';
import { compileSteps } from '../scripts/builder.js';
import { registerScenarioRoutes, resolveScriptPath, sdkImportFor, SDK_PATH } from './scenarios.js';
import { registerRecorderRoutes } from './recorder.js';
import type { RecorderManager } from '../recorder/session.js';
import { audit, previewPromotion, promoteCaptures, rollbackReference, ValidationError } from '../services/references.js';

export interface ApiDeps {
  db: Db;
  store: ArtifactStore;
  config: Config;
  recorder: RecorderManager;
}


const uuid = z.string().uuid();
const reviewer = (req: FastifyRequest) => {
  const v = req.headers['x-reviewer'];
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 120) : 'anonymous';
};

/** A new scenario starts as an empty visual-builder file, so it can be edited in the builder right away. */
function scenarioTemplate(name: string, viewports: string[], scriptFile: string): string {
  return compileSteps({ name, tags: [], viewports, steps: [] }, sdkImportFor(scriptFile));
}

async function listScripts(dir: string, base = dir): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await listScripts(full, base)));
    else if (/\.(mjs|js)$/.test(e.name)) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

export function registerApi(app: FastifyInstance, deps: ApiDeps): void {
  const { db, store, config } = deps;
  registerScenarioRoutes(app, { db, config });
  registerRecorderRoutes(app, { db, config, recorder: deps.recorder });

  app.get('/api/health', async () => {
    await db.query('SELECT 1');
    return { ok: true, time: new Date().toISOString() };
  });

  // ---------- Projects ----------
  app.get('/api/projects', async () => {
    const res = await db.query(
      `SELECT p.id, p.name, p.settings, p.created_at,
              (SELECT count(*)::int FROM scenarios s WHERE s.project_id = p.id) AS scenario_count
         FROM projects p ORDER BY p.name`,
    );
    return res.rows.map((r) => ({ ...r, settings: publicSettings(withDefaults(r.settings)) }));
  });

  app.post('/api/projects', async (req, reply) => {
    const body = z.object({ name: z.string().trim().min(1).max(80), settings: z.unknown().optional() }).parse(req.body);
    const settings = withDefaults(body.settings);
    const res = await db.query(
      'INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id, name, settings, created_at',
      [body.name, JSON.stringify(settings)],
    );
    await withTx(db, (tx) => audit(tx, reviewer(req), 'project.create', res.rows[0].id, { name: body.name }));
    reply.code(201);
    return res.rows[0];
  });

  app.get('/api/projects/:id', async (req) => {
    const { id } = req.params as { id: string };
    uuid.parse(id);
    const p = await db.query('SELECT id, name, settings, created_at FROM projects WHERE id = $1', [id]);
    if (!p.rows[0]) return notFound();
    const scenarios = await db.query(
      `SELECT id, name, script_path, tags, viewports, updated_at FROM scenarios WHERE project_id = $1 ORDER BY name`,
      [id],
    );
    return { ...p.rows[0], settings: publicSettings(withDefaults(p.rows[0].settings)), scenarios: scenarios.rows };
  });

  app.put('/api/projects/:id/settings', async (req) => {
    const { id } = req.params as { id: string };
    const current = await db.query('SELECT settings FROM projects WHERE id = $1', [id]);
    if (!current.rows[0]) return notFound();
    // Credentials are managed only through the auth-profile routes; keep the stored ones.
    const body = ProjectSettings.parse(req.body);
    const settings = { ...body, authProfiles: withDefaults(current.rows[0].settings).authProfiles };
    const res = await db.query(
      'UPDATE projects SET settings = $2, updated_at = now() WHERE id = $1 RETURNING id, settings',
      [id, JSON.stringify(settings)],
    );
    await withTx(db, (tx) => audit(tx, reviewer(req), 'project.settings', id, {}));
    return { id, settings: publicSettings(withDefaults(res.rows[0].settings)) };
  });

  // ---------- Auth profiles (reusable sign-in; password encrypted at rest) ----------
  app.put('/api/projects/:id/auth-profiles/:name', async (req) => {
    const { id, name } = req.params as { id: string; name: string };
    uuid.parse(id);
    const body = AuthProfileSchema.omit({ passwordCipher: true }).extend({
      password: z.string().min(1).max(500).optional(),
    }).parse(req.body);
    const project = await db.query('SELECT settings FROM projects WHERE id = $1', [id]);
    if (!project.rows[0]) return notFound();
    const settings = withDefaults(project.rows[0].settings);
    const existing = settings.authProfiles[name];
    if (!body.password && !existing) throw new ValidationError('a password is required for a new profile');
    let passwordCipher = existing?.passwordCipher;
    if (body.password) passwordCipher = encryptSecret(body.password);
    const { password: _omit, ...fields } = body;
    const profile: AuthProfile = { ...fields, passwordCipher: passwordCipher! };
    const next = { ...settings, authProfiles: { ...settings.authProfiles, [name]: profile } };
    await db.query('UPDATE projects SET settings = $2, updated_at = now() WHERE id = $1', [id, JSON.stringify(next)]);
    await withTx(db, (tx) => audit(tx, reviewer(req), 'auth_profile.save', `${id}:${name}`, { passwordChanged: !!body.password }));
    return { ok: true, name, passwordSet: true };
  });

  app.delete('/api/projects/:id/auth-profiles/:name', async (req) => {
    const { id, name } = req.params as { id: string; name: string };
    uuid.parse(id);
    const project = await db.query('SELECT settings FROM projects WHERE id = $1', [id]);
    if (!project.rows[0]) return notFound();
    const settings = withDefaults(project.rows[0].settings);
    const { [name]: _removed, ...rest } = settings.authProfiles;
    await db.query('UPDATE projects SET settings = $2, updated_at = now() WHERE id = $1',
      [id, JSON.stringify({ ...settings, authProfiles: rest })]);
    await withTx(db, (tx) => audit(tx, reviewer(req), 'auth_profile.delete', `${id}:${name}`, {}));
    return { ok: true };
  });

  // ---------- Scripts and scenarios ----------
  // Type declarations for the script editor's autocomplete (SDK plus Puppeteer subset).
  app.get('/api/editor/types', async (_req, reply) => {
    const dir = path.dirname(SDK_PATH);
    const [sdk, pptr] = await Promise.all([readFile(path.join(dir, 'index.d.ts'), 'utf8'), readFile(path.join(dir, 'puppeteer.d.ts'), 'utf8')]);
    reply.type('application/json');
    return { sdk, puppeteer: pptr };
  });

  app.get('/api/scripts', async () => ({ scriptsDir: config.scriptsDir, scripts: await listScripts(config.scriptsDir) }));

  app.post('/api/projects/:id/scenarios', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({
      name: z.string().trim().min(1).max(120),
      scriptPath: z.string().min(1).max(300),
      tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
      viewports: z.array(z.string().min(1)).min(1).default(['desktop']),
      createTemplate: z.boolean().default(false),
    }).parse(req.body);
    const project = await db.query('SELECT settings FROM projects WHERE id = $1', [id]);
    if (!project.rows[0]) return notFound();
    const settings = withDefaults(project.rows[0].settings);
    for (const v of body.viewports) {
      if (!settings.viewports[v]) throw new ValidationError(`viewport "${v}" is not defined for this project`);
    }
    const file = resolveScriptPath(config.scriptsDir, body.scriptPath);
    if (body.createTemplate) {
      await mkdir(path.dirname(file), { recursive: true });
      try {
        await writeFile(file, scenarioTemplate(body.name, body.viewports, file), { flag: 'wx' });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new ValidationError('a script already exists at that path');
        throw err;
      }
    } else {
      await readFile(file).catch(() => { throw new ValidationError('script file does not exist; enable createTemplate'); });
    }
    const res = await db.query(
      `INSERT INTO scenarios (project_id, name, script_path, tags, viewports)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, name, script_path, tags, viewports`,
      [id, body.name, body.scriptPath, body.tags, body.viewports],
    );
    await withTx(db, (tx) => audit(tx, reviewer(req), 'scenario.create', res.rows[0].id, { scriptPath: body.scriptPath }));
    reply.code(201);
    return res.rows[0];
  });

  app.patch('/api/scenarios/:id', async (req) => {
    const { id } = req.params as { id: string };
    const body = z.object({
      name: z.string().trim().min(1).max(120).optional(),
      tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
      viewports: z.array(z.string().min(1)).min(1).optional(),
    }).parse(req.body);
    const res = await db.query(
      `UPDATE scenarios SET name = COALESCE($2, name), tags = COALESCE($3, tags),
              viewports = COALESCE($4, viewports), updated_at = now()
        WHERE id = $1 RETURNING id, name, script_path, tags, viewports`,
      [id, body.name ?? null, body.tags ?? null, body.viewports ?? null],
    );
    if (!res.rows[0]) return notFound();
    return res.rows[0];
  });

  // ---------- Runs ----------
  app.post('/api/projects/:id/runs', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({
      environment: z.string().min(1),
      scenarioIds: z.array(uuid).optional(),
      tags: z.array(z.string()).optional(),
      viewports: z.array(z.string()).optional(),
      priority: z.number().int().min(-10).max(10).default(0),
    }).parse(req.body);

    const proj = await db.query('SELECT settings FROM projects WHERE id = $1', [id]);
    if (!proj.rows[0]) return notFound();
    const settings = withDefaults(proj.rows[0].settings);
    const env = settings.environments[body.environment];
    if (!env) throw new ValidationError(`environment "${body.environment}" is not configured for this project`);

    const scenarios = (await db.query<{ id: string; viewports: string[]; tags: string[] }>(
      'SELECT id, viewports, tags FROM scenarios WHERE project_id = $1', [id])).rows
      .filter((s) => !body.scenarioIds || body.scenarioIds.includes(s.id))
      .filter((s) => !body.tags?.length || body.tags.some((t) => s.tags.includes(t)));
    if (scenarios.length === 0) throw new ValidationError('no scenarios match this run');

    const items: { scenarioId: string; viewport: string }[] = [];
    for (const s of scenarios) {
      for (const v of s.viewports) {
        if (body.viewports && !body.viewports.includes(v)) continue;
        if (!settings.viewports[v]) throw new ValidationError(`viewport "${v}" is not defined for this project`);
        items.push({ scenarioId: s.id, viewport: v });
      }
    }
    if (items.length === 0) throw new ValidationError('no scenario/viewport combinations match this run');

    const run = await withTx(db, async (tx) => {
      const r = await tx.query<{ id: string }>(
        `INSERT INTO runs (project_id, environment, base_url, status, requested_by, priority)
         VALUES ($1, $2, $3, 'queued', $4, $5) RETURNING id`,
        [id, body.environment, env.baseUrl, reviewer(req), body.priority],
      );
      for (const it of items) {
        await tx.query(
          `INSERT INTO run_items (run_id, scenario_id, viewport, browser_key, priority, status)
           VALUES ($1, $2, $3, $4, $5, 'queued')`,
          [r.rows[0].id, it.scenarioId, it.viewport, config.browserKey, body.priority],
        );
      }
      await audit(tx, reviewer(req), 'run.create', r.rows[0].id, { environment: body.environment, items: items.length });
      return r.rows[0];
    });
    reply.code(201);
    return { id: run.id, items: items.length };
  });

  app.get('/api/runs', async (req) => {
    const q = z.object({ projectId: uuid.optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    const res = await db.query(
      `SELECT r.id, r.project_id, p.name AS project_name, r.environment, r.base_url, r.status, r.cancel_requested,
              r.requested_by, r.created_at, r.started_at, r.finished_at,
              (SELECT count(*)::int FROM run_items i WHERE i.run_id = r.id) AS item_total,
              (SELECT count(*)::int FROM run_items i WHERE i.run_id = r.id AND i.status IN ('done','script_failure','infra_failure','cancelled')) AS item_finished
         FROM runs r JOIN projects p ON p.id = r.project_id
        WHERE ($1::uuid IS NULL OR r.project_id = $1)
        ORDER BY r.created_at DESC LIMIT $2`,
      [q.projectId ?? null, q.limit],
    );
    return res.rows;
  });

  app.get('/api/runs/:id', async (req) => {
    const { id } = req.params as { id: string };
    uuid.parse(id);
    const run = await db.query(
      `SELECT r.*, p.name AS project_name FROM runs r JOIN projects p ON p.id = r.project_id WHERE r.id = $1`,
      [id],
    );
    if (!run.rows[0]) return notFound();
    const items = await db.query(
      `SELECT i.id, i.scenario_id, s.name AS scenario_name, i.viewport, i.status, i.attempts, i.error,
              i.diagnostics, i.started_at, i.finished_at,
              (SELECT count(*)::int FROM captures c WHERE c.run_item_id = i.id) AS capture_count
         FROM run_items i JOIN scenarios s ON s.id = i.scenario_id
        WHERE i.run_id = $1 ORDER BY s.name, i.viewport`,
      [id],
    );
    const counts = await db.query(
      `SELECT status, count(*)::int AS n FROM captures WHERE run_id = $1 GROUP BY status`,
      [id],
    );
    return {
      ...run.rows[0],
      items: items.rows,
      captureCounts: Object.fromEntries(counts.rows.map((r) => [r.status, r.n])),
    };
  });

  app.post('/api/runs/:id/cancel', async (req) => {
    const { id } = req.params as { id: string };
    await withTx(db, async (tx) => {
      const r = await tx.query(
        `UPDATE runs SET cancel_requested = true WHERE id = $1 AND status IN ('queued', 'running') RETURNING id`,
        [id],
      );
      if (!r.rows[0]) throw new ValidationError('run is not active');
      await tx.query(
        `UPDATE run_items SET status = 'cancelled', error = 'cancelled before start', finished_at = now()
          WHERE run_id = $1 AND status = 'queued'`,
        [id],
      );
      await audit(tx, reviewer(req), 'run.cancel', id, {});
    });
    // Finalise immediately when nothing is still running; otherwise the worker finalises it.
    await db.query(
      `UPDATE runs r SET status = 'cancelled', finished_at = now()
        WHERE r.id = $1 AND r.status IN ('queued', 'running')
          AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = r.id AND i.status = 'running')`,
      [id],
    );
    return { ok: true };
  });

  // ---------- Captures ----------
  app.get('/api/captures', async (req) => {
    const q = z.object({
      projectId: uuid.optional(),
      runId: uuid.optional(),
      scenarioId: uuid.optional(),
      status: z.string().optional(),
      reviewStatus: z.string().optional(),
      viewport: z.string().optional(),
      minMismatchPct: z.coerce.number().min(0).optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(req.query);
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (q.projectId) add('p.id = ?', q.projectId);
    if (q.runId) add('c.run_id = ?', q.runId);
    if (q.scenarioId) add('s.id = ?', q.scenarioId);
    if (q.status) add('c.status = ?', q.status);
    if (q.reviewStatus) add('c.review_status = ?', q.reviewStatus);
    if (q.viewport) add('c.viewport = ?', q.viewport);
    if (q.minMismatchPct !== undefined) add('c.mismatch_pct >= ?', q.minMismatchPct);
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM captures c
         JOIN capture_definitions cd ON cd.id = c.capture_definition_id
         JOIN scenarios s ON s.id = cd.scenario_id JOIN projects p ON p.id = s.project_id ${whereSql}`,
      params,
    );
    params.push(q.limit, q.offset);
    const rows = await db.query(
      `SELECT c.id, c.run_id, c.status, c.review_status, c.review_comment, c.viewport, c.browser_key,
              c.reference_revision, c.current_sha256, c.reference_sha256, c.diff_sha256,
              c.width, c.height, c.reference_width, c.reference_height,
              c.mismatch_pixels, c.mismatch_pct, c.masked_mismatch_pixels, c.regions, c.duration_ms, c.created_at,
              cd.key, s.id AS scenario_id, s.name AS scenario_name, s.tags, p.id AS project_id, p.name AS project_name,
              i.error AS item_error, c.stability->>'reason' AS unstable_reason
         FROM captures c
         JOIN run_items i ON i.id = c.run_item_id
         JOIN capture_definitions cd ON cd.id = c.capture_definition_id
         JOIN scenarios s ON s.id = cd.scenario_id JOIN projects p ON p.id = s.project_id
         ${whereSql}
        ORDER BY c.created_at DESC, c.id
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
    return { total: total.rows[0].n, items: rows.rows };
  });

  app.get('/api/captures/:id', async (req) => {
    const { id } = req.params as { id: string };
    uuid.parse(id);
    const res = await db.query(
      `SELECT c.*, cd.key, s.id AS scenario_id, s.name AS scenario_name, p.name AS project_name,
              i.diagnostics, i.error AS item_error, r.environment, r.base_url
         FROM captures c
         JOIN run_items i ON i.id = c.run_item_id
         JOIN runs r ON r.id = c.run_id
         JOIN capture_definitions cd ON cd.id = c.capture_definition_id
         JOIN scenarios s ON s.id = cd.scenario_id JOIN projects p ON p.id = s.project_id
        WHERE c.id = $1`,
      [id],
    );
    if (!res.rows[0]) return notFound();
    return res.rows[0];
  });

  app.post('/api/captures/review', async (req) => {
    const body = z.object({
      captureIds: z.array(uuid).min(1).max(1000),
      decision: z.enum(['approved', 'rejected', 'pending']),
      comment: z.string().max(2000).default(''),
    }).parse(req.body);
    const res = await withTx(db, async (tx) => {
      const r = await tx.query(
        `UPDATE captures SET review_status = $2, review_comment = $3, reviewed_by = $4
          WHERE id = ANY($1::uuid[]) AND review_status <> 'promoted' RETURNING id`,
        [body.captureIds, body.decision, body.comment, reviewer(req)],
      );
      await audit(tx, reviewer(req), 'capture.review', `captures:${body.captureIds.length}`, { decision: body.decision });
      return r.rowCount ?? 0;
    });
    return { updated: res };
  });

  // ---------- Promotion and references ----------
  app.post('/api/promotions/preview', async (req) => {
    const body = z.object({ captureIds: z.array(uuid).min(1).max(1000) }).parse(req.body);
    const items = await previewPromotion(db, body.captureIds);
    return { items, eligibleCount: items.filter((i) => i.eligible).length };
  });

  app.post('/api/promotions', async (req) => {
    const body = z.object({
      items: z.array(z.object({ captureId: uuid, expectedRevision: z.number().int().min(0) })).min(1).max(1000),
      comment: z.string().max(2000).default(''),
    }).parse(req.body);
    const promoted = await promoteCaptures(db, { items: body.items, reviewer: reviewer(req), comment: body.comment });
    return { promoted };
  });

  app.get('/api/references', async (req) => {
    const q = z.object({ projectId: uuid.optional() }).parse(req.query);
    const res = await db.query(
      `SELECT h.id, h.viewport, h.browser_key, h.current_revision, h.current_sha256, h.updated_at,
              cd.key, s.id AS scenario_id, s.name AS scenario_name, p.id AS project_id, p.name AS project_name
         FROM reference_heads h
         JOIN capture_definitions cd ON cd.id = h.capture_definition_id
         JOIN scenarios s ON s.id = cd.scenario_id JOIN projects p ON p.id = s.project_id
        WHERE ($1::uuid IS NULL OR p.id = $1)
        ORDER BY s.name, cd.key, h.viewport`,
      [q.projectId ?? null],
    );
    return res.rows;
  });

  app.get('/api/references/:headId/revisions', async (req) => {
    const { headId } = req.params as { headId: string };
    uuid.parse(headId);
    const res = await db.query(
      `SELECT revision, kind, sha256, previous_revision, previous_sha256, rolled_back_to, source_run_id,
              source_capture_id, reviewer, comment, browser_key, viewport, script_revision, created_at
         FROM reference_revisions WHERE head_id = $1 ORDER BY revision DESC`,
      [headId],
    );
    return res.rows;
  });

  app.post('/api/references/:headId/rollback', async (req) => {
    const { headId } = req.params as { headId: string };
    uuid.parse(headId);
    const body = z.object({
      toRevision: z.number().int().min(1),
      expectedRevision: z.number().int().min(0),
      comment: z.string().max(2000).default(''),
    }).parse(req.body);
    return rollbackReference(db, { headId, ...body, reviewer: reviewer(req) });
  });

  // ---------- Artifacts ----------
  app.get('/api/artifacts/:sha256', async (req, reply) => {
    const { sha256 } = req.params as { sha256: string };
    if (!/^[0-9a-f]{64}$/.test(sha256)) return notFound();
    const bytes = await store.read(sha256);
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    reply.type('image/png');
    return bytes;
  });

  app.get('/api/audit', async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    return (await db.query('SELECT * FROM audit_events ORDER BY id DESC LIMIT $1', [q.limit])).rows;
  });

}

/** Settings as returned to clients: credentials are reported as a flag, never as ciphertext. */
function publicSettings(settings: ReturnType<typeof withDefaults>) {
  const authProfiles = Object.fromEntries(
    Object.entries(settings.authProfiles).map(([name, p]) => {
      const { passwordCipher: _c, ...rest } = p;
      return [name, { ...rest, passwordSet: true }];
    }),
  );
  return { ...settings, authProfiles };
}

function notFound(): never {
  const err = new Error('not found') as Error & { statusCode: number };
  err.statusCode = 404;
  throw err;
}
