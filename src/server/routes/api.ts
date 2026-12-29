import { SEVERITIES } from '../../shared/explanation.js';
import { metrics } from '../services/metrics.js';
import { readdir, readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { aiAvailable, generateUiPrompt, UI_PROMPT_MODEL } from '../services/uiPrompt.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { AuthProfileSchema, MANAGED_SETTINGS, parseNewSettings, publicSettings, updateSettings, withDefaults, type AuthProfile } from './schemas.js';
import { parseCurl, CurlParseError } from '../capture/curl.js';
import { encryptSecret } from '../security/secrets.js';
import { compileSteps } from '../scripts/builder.js';
import { registerScenarioRoutes, resolveScriptPath } from './scenarios.js';
import { SDK_PACKAGE, SDK_PATH } from '../scripts/sdkPackage.js';
import { registerRecorderRoutes } from './recorder.js';
import { registerVisitRoutes } from './visits.js';
import { registerAfterDeployRoutes } from './afterDeploy.js';
import { registerAuthRoutes } from './auth.js';
import { cancelRun, createRun, retryRun } from '../services/runs.js';
import { runOutcomes, runVerdict } from '../services/verdict.js';
import { setStartGroup } from '../services/startGroup.js';
import { maskUnstable, setAside, setLimits, settingsForCapture } from '../services/checkpointSettings.js';
import { addIgnoredArea, areasForCapture, removeIgnoredArea } from '../services/ignoredAreas.js';
import { deleteProject, deleteScenario } from '../services/projects.js';
import { registerPhase3Routes } from './phase3.js';
import { registerMonitorRoutes } from './monitor.js';
import { groupFailures } from '../../shared/causes.js';
import { splitKey, tagsOf, type ScenarioTable } from '../../shared/table.js';
import { executionState, isFailed, TERMINAL_STATUSES } from '../../shared/execution.js';
import { environmentChanges } from '../capture/environment.js';
import type { RecorderManager } from '../recorder/session.js';
import { audit, brokenReferences, previewPromotion, promoteCaptures, reviewCaptures, rollbackReference, ValidationError, setRetired } from '../services/references.js';

export interface ApiDeps {
  db: Db;
  store: ArtifactStore;
  config: Config;
  recorder: RecorderManager;
  aiClient?: import('@anthropic-ai/sdk').default;
}


const uuid = z.string().uuid();
const PNG_SIGNATURE = 0x89504e47;
const JPEG_SIGNATURE = 0xffd8ff;
const reviewer = (req: FastifyRequest) => req.actor;

/** A new scenario starts as an empty visual-builder file, so it can be edited in the builder right away. */
function scenarioTemplate(name: string, viewports: string[]): string {
  return compileSteps({ name, tags: [], viewports, steps: [] }, SDK_PACKAGE);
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
  registerVisitRoutes(app, { db, config, recorder: deps.recorder });
  registerAfterDeployRoutes(app, { config });
  registerAuthRoutes(app, { db, cookieSecure: config.cookieSecure, oidc: config.oidc });
  registerPhase3Routes(app, { db, store, config });
  registerMonitorRoutes(app, { db, store });

  // Alive: the process answers. Health: it can also reach the database.
  app.get('/api/live', async () => ({ ok: true }));
  app.get('/api/metrics', async (_req, reply) => reply.type('text/plain; version=0.0.4; charset=utf-8').send(await metrics(db, config.dataDir)));
  app.get('/api/health', async () => {
    await db.query('SELECT 1');
    return { ok: true, time: new Date().toISOString() };
  });

  // ---------- Projects ----------
  // Archived projects are left out; ?archived=true lists only those.
  app.get('/api/projects', async (req) => {
    const { archived } = z.object({ archived: z.enum(['true', 'false']).default('false') }).parse(req.query);
    const res = await db.query(
      `SELECT p.id, p.name, p.settings, p.created_at, p.archived_at,
              (SELECT count(*)::int FROM scenarios s WHERE s.project_id = p.id AND s.archived_at IS NULL) AS scenario_count
         FROM projects p WHERE (p.archived_at IS NOT NULL) = $1 AND ($2::uuid[] IS NULL OR p.id = ANY($2)) ORDER BY p.name`,
      [archived === 'true', req.projects],
    );
    return res.rows.map((r) => ({ ...r, settings: publicSettings(withDefaults(r.settings), req.role) }));
  });

  app.post('/api/projects', async (req, reply) => {
    const body = z.object({ name: z.string().trim().min(1).max(80), settings: z.unknown().optional() }).parse(req.body);
    const settings = parseNewSettings({ timezone: config.defaultTimezone, locale: config.defaultLocale, ...(body.settings as object | undefined), secretEnv: {}, authProfiles: {} });
    const res = await db.query(
      'INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id, name, settings, created_at',
      [body.name, JSON.stringify(settings)],
    );
    await withTx(db, (tx) => audit(tx, reviewer(req), 'project.create', res.rows[0].id, { name: body.name }));
    reply.code(201);
    return { ...res.rows[0], settings: publicSettings(settings, req.role) };
  });

  app.get('/api/projects/:id', async (req) => {
    const { id } = req.params as { id: string };
    uuid.parse(id);
    const p = await db.query('SELECT id, name, settings, created_at, archived_at FROM projects WHERE id = $1', [id]);
    if (!p.rows[0]) return notFound();
    const scenarios = await db.query(
      `SELECT id, name, script_path, tags, viewports, start_group, updated_at, archived_at, data FROM scenarios WHERE project_id = $1 ORDER BY name`,
      [id],
    );
    // Of a table only what a list of scenarios shows. The scenario's own page loads the rest.
    const listed = scenarios.rows.map(({ data, ...s }: { data: ScenarioTable | null; archived_at: Date | null }) => ({ ...s, rows: data?.rows.length ?? null, row_tags: data ? tagsOf(data) : [] }));
    return { ...p.rows[0], settings: publicSettings(withDefaults(p.rows[0].settings), req.role),
      scenarios: listed.filter((s) => !s.archived_at), archivedScenarios: listed.filter((s) => s.archived_at),
    };
  });

  // Archiving stops something from running and takes it out of lists. Its runs, references and scripts are kept.
  for (const [kind, table] of [['project', 'projects'], ['scenario', 'scenarios']] as const) {
    app.put(`/api/${table}/:id/archived`, async (req) => {
      const id = uuid.parse((req.params as { id: string }).id);
      const { archived } = z.object({ archived: z.boolean() }).parse(req.body);
      return withTx(db, async (tx) => {
        const row = (await tx.query<{ archived_at: Date | null }>(`SELECT archived_at FROM ${table} WHERE id = $1 FOR UPDATE`, [id])).rows[0];
        if (!row) return notFound();
        if ((row.archived_at !== null) !== archived) {
          await tx.query(`UPDATE ${table} SET archived_at = CASE WHEN $2 THEN now() END, updated_at = now() WHERE id = $1`, [id, archived]);
          await audit(tx, reviewer(req), `${kind}.${archived ? 'archive' : 'restore'}`, id, {});
        }
        return { ok: true, archived };
      });
    });
  }

  // Permanent, unlike archiving. The name is asked for again so that a wrong id deletes nothing.
  app.delete('/api/projects/:id', async (req) => {
    const id = uuid.parse((req.params as { id: string }).id);
    const { name } = z.object({ name: z.string() }).parse(req.body ?? {});
    const deleted = await deleteProject(db, config.scriptsDir, { id, name, actor: reviewer(req) });
    return deleted ? { ok: true, ...deleted } : notFound();
  });

  app.delete('/api/scenarios/:id', async (req) => {
    const id = uuid.parse((req.params as { id: string }).id);
    const { name } = z.object({ name: z.string() }).parse(req.body ?? {});
    const deleted = await deleteScenario(db, config.scriptsDir, { id, name, actor: reviewer(req) });
    return deleted ? { ok: true, ...deleted } : notFound();
  });

  app.put('/api/projects/:id/settings', async (req) => {
    const { id } = req.params as { id: string };
    const body = parseNewSettings(req.body);
    const saved = await updateSettings(db, uuid.parse(id), (stored) => ({
      ...body, ...Object.fromEntries(MANAGED_SETTINGS.map((k) => [k, stored[k]])),
    }), async (tx) => {
      // Without this check, every run of such a scenario would be refused from now on.
      const used = (await tx.query<{ name: string; viewport: string }>(
        `SELECT s.name, v AS viewport FROM scenarios s, unnest(s.viewports) v
          WHERE s.project_id = $1 AND s.archived_at IS NULL AND v <> ALL($2) ORDER BY s.name, v`, [id, Object.keys(body.viewports)])).rows;
      if (used.length) {
        throw new ValidationError(`viewport "${used[0].viewport}" is still used by ${[...new Set(used.filter((u) => u.viewport === used[0].viewport).map((u) => `"${u.name}"`))].join(', ')}; remove it from there first`);
      }
      await audit(tx, reviewer(req), 'project.settings', id, {});
    });
    if (!saved) return notFound();
    return { id, settings: publicSettings(saved, req.role) };
  });

  // ---------- Secret variables (write-only) ----------
  const variableName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/, 'use letters, digits and underscores, not starting with a digit');
  app.put('/api/projects/:id/secrets/:name', async (req) => {
    const { id, name } = req.params as { id: string; name: string };
    const key = variableName.parse(name);
    const { value } = z.object({ value: z.string().min(1).max(10_000) }).parse(req.body);
    const cipher = encryptSecret(value);
    const saved = await updateSettings(db, uuid.parse(id), (s) => {
      // A plain variable of the same name would still hold the value in the clear.
      const { [key]: _plain, ...env } = s.env;
      return { ...s, env, secretEnv: { ...s.secretEnv, [key]: cipher } };
    }, (tx) => audit(tx, reviewer(req), 'secret.save', `${id}:${key}`, {}));
    return saved ? { ok: true, name: key } : notFound();
  });

  app.delete('/api/projects/:id/secrets/:name', async (req) => {
    const { id, name } = req.params as { id: string; name: string };
    const saved = await updateSettings(db, uuid.parse(id), (s) => {
      const { [name]: removed, ...secretEnv } = s.secretEnv;
      return removed === undefined ? notFound() : { ...s, secretEnv };
    }, (tx) => audit(tx, reviewer(req), 'secret.delete', `${id}:${name}`, {}));
    return saved ? { ok: true } : notFound();
  });

  // ---------- Auth profiles (reusable sign-in; password encrypted at rest) ----------
  app.put('/api/projects/:id/auth-profiles/:name', async (req) => {
    const { id, name } = req.params as { id: string; name: string };
    uuid.parse(id);
    const body = AuthProfileSchema.omit({ passwordCipher: true, cookieUrl: true, cookieNames: true }).extend({
      password: z.string().min(1).max(500).optional(),
      /** cookies kind: a pasted cURL command. Parsed here; only its cookies are kept, encrypted. */
      curl: z.string().min(1).max(200_000).optional(),
    }).parse(req.body);
    let profile!: AuthProfile;
    let secretChanged = false;
    const saved = await updateSettings(db, id, (settings) => {
      const existing = settings.authProfiles[name];
      const sameKind = existing && existing.kind === body.kind ? existing : undefined;
      const { password, curl, ...fields } = body;
      if (body.kind === 'cookies') {
        if (!curl && !sameKind) throw new ValidationError('paste a cURL command for a new session profile');
        let cookieUrl = sameKind?.cookieUrl;
        let cookieNames = sameKind?.cookieNames;
        let passwordCipher = sameKind?.passwordCipher;
        if (curl) {
          let parsed;
          try { parsed = parseCurl(curl); } catch (e) {
            if (e instanceof CurlParseError) throw new ValidationError(`cURL command: ${e.message}`);
            throw e;
          }
          cookieUrl = parsed.url;
          cookieNames = parsed.cookies.map((c) => c.name);
          passwordCipher = encryptSecret(JSON.stringify(parsed.cookies));
          secretChanged = true;
        }
        profile = { ...fields, usernameSelector: '', passwordSelector: '', username: '', cookieUrl, cookieNames, passwordCipher: passwordCipher! };
      } else {
        if (!fields.usernameSelector || !fields.passwordSelector || !fields.username) {
          throw new ValidationError('a form profile needs the username and password field selectors and a username');
        }
        if (!password && !sameKind) throw new ValidationError('a password is required for a new profile');
        const passwordCipher = password ? encryptSecret(password) : sameKind!.passwordCipher;
        secretChanged = !!password;
        profile = { ...fields, passwordCipher };
      }
      return { ...settings, authProfiles: { ...settings.authProfiles, [name]: profile } };
    }, (tx) => audit(tx, reviewer(req), 'auth_profile.save', `${id}:${name}`, { kind: profile.kind, secretChanged, passwordChanged: secretChanged }));
    if (!saved) return notFound();
    if (profile.kind === 'cookies') return { ok: true, name, passwordSet: true, cookieUrl: profile.cookieUrl, cookieNames: profile.cookieNames };
    return { ok: true, name, passwordSet: true };
  });

  app.delete('/api/projects/:id/auth-profiles/:name', async (req) => {
    const { id, name } = req.params as { id: string; name: string };
    const saved = await updateSettings(db, uuid.parse(id), (settings) => {
      const { [name]: _removed, ...authProfiles } = settings.authProfiles;
      return { ...settings, authProfiles };
    }, (tx) => audit(tx, reviewer(req), 'auth_profile.delete', `${id}:${name}`, {}));
    return saved ? { ok: true } : notFound();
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
    // Registering a file makes it readable, so a limited token may not pick up another project's.
    if (req.projects && (await db.query('SELECT 1 FROM scenarios WHERE script_path = $1 AND project_id <> ALL($2::uuid[])', [body.scriptPath, req.projects])).rowCount) {
      throw new ValidationError('this script belongs to another project');
    }
    if (body.createTemplate) {
      await mkdir(path.dirname(file), { recursive: true });
      try {
        await writeFile(file, scenarioTemplate(body.name, body.viewports), { flag: 'wx' });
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
      /** The step group that runs first; null for none. */
      startGroup: z.string().min(1).max(80).nullable().optional(),
    }).parse(req.body);
    return withTx(db, async (tx) => {
      // The project is locked, so the chosen group cannot be deleted or changed at the same time.
      const project = (await tx.query<{ settings: unknown }>(
        'SELECT settings FROM projects WHERE id = (SELECT project_id FROM scenarios WHERE id = $1) FOR UPDATE', [uuid.parse(id)])).rows[0];
      if (!project) return notFound();
      if (body.startGroup !== undefined) await setStartGroup(tx, withDefaults(project.settings), id, body.startGroup, reviewer(req));
      return (await tx.query(
        `UPDATE scenarios SET name = COALESCE($2, name), tags = COALESCE($3, tags),
                viewports = COALESCE($4, viewports), updated_at = now()
          WHERE id = $1 RETURNING id, name, script_path, tags, viewports, start_group`,
        [id, body.name ?? null, body.tags ?? null, body.viewports ?? null],
      )).rows[0];
    });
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
      baseUrl: z.string().trim().min(1).max(2000).optional(),
      git: z.object({
        repository: z.string().max(200).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/, 'use owner/name').optional(),
        commit: z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/, 'use the full commit SHA').optional(),
        branch: z.string().trim().min(1).max(250).optional(),
        baseCommits: z.array(z.string().regex(/^([0-9a-f]{40}|[0-9a-f]{64})$/)).max(500).optional(),
        buildUrl: z.string().max(2000).regex(/^https?:\/\//, 'use an http:// or https:// address').optional(),
        pullRequest: z.object({ number: z.number().int().min(1), url: z.string().max(2000).regex(/^https?:\/\//, 'use an http:// or https:// address').optional() }).optional(),
      }).optional(),
    }).parse(req.body);

    const proj = await db.query('SELECT settings FROM projects WHERE id = $1', [id]);
    if (!proj.rows[0]) return notFound();
    const settings = withDefaults(proj.rows[0].settings);
    const idempotencyKey = z.string().min(8).max(200).optional().parse(req.headers['idempotency-key']);
    const run = await withTx(db, (tx) => createRun(tx, {
      idempotencyKey,
      projectId: id, settings, environment: body.environment, scenarioIds: body.scenarioIds, tags: body.tags,
      viewports: body.viewports, priority: body.priority, requestedBy: reviewer(req), browserKey: config.browserKey, git: body.git, baseUrl: body.baseUrl,
    }));
    reply.code(run.existing ? 200 : 201);
    return { id: run.id, items: run.items, reportsStatus: !!(config.githubToken && config.workerEnabled && body.git?.repository && body.git.commit) };
  });

  app.get('/api/runs', async (req) => {
    const q = z.object({ projectId: uuid.optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    const res = await db.query(
      `SELECT r.id, r.project_id, p.name AS project_name, r.environment, r.base_url, r.status, r.cancel_requested,
              r.requested_by, r.created_at, r.started_at, r.finished_at, r.branch, r.commit_sha, r.baseline_branch,
              (SELECT count(*)::int FROM run_items i WHERE i.run_id = r.id AND NOT i.superseded) AS item_total,
              (SELECT count(*)::int FROM run_items i WHERE i.run_id = r.id AND NOT i.superseded AND i.status = ANY($3)) AS item_finished
         FROM runs r JOIN projects p ON p.id = r.project_id
        WHERE ($1::uuid IS NULL OR r.project_id = $1) AND ($4::uuid[] IS NULL OR r.project_id = ANY($4))
        ORDER BY r.created_at DESC LIMIT $2`,
      [q.projectId ?? null, q.limit, TERMINAL_STATUSES, req.projects],
    );
    const outcomes = await runOutcomes(db, res.rows.map((r) => r.id));
    return res.rows.map((r) => ({ ...r, ...outcomes.get(r.id) }));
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
      `SELECT i.id, i.scenario_id, s.name AS scenario_name, i.row_key, i.viewport, i.status, i.phase, i.current_step, i.attempts, i.error, i.retry, i.superseded, i.resources,
              i.diagnostics, i.failure_sha256, i.started_at, i.finished_at,
              (SELECT count(*)::int FROM captures c WHERE c.run_item_id = i.id) AS capture_count
         FROM run_items i JOIN scenarios s ON s.id = i.scenario_id
        WHERE i.run_id = $1 ORDER BY s.name, i.row_key, i.viewport, i.retry DESC`,
      [id],
    );
    const counts = await db.query(
      `SELECT status, count(*)::int AS n FROM captures WHERE run_id = $1 AND NOT superseded GROUP BY status`,
      [id],
    );
    return {
      ...run.rows[0],
      ...(await runOutcomes(db, [id])).get(id),
      items: items.rows.map((i) => ({ ...i, state: executionState(i.status, i.phase) })),
      /** What failed, sorted by what the failures have in common. */
      causes: groupFailures(items.rows.filter((i) => !i.superseded).map((i) => ({ id: i.id, status: i.status, error: i.error, diagnostics: i.diagnostics, failed: isFailed(i.status) }))),
      captureCounts: Object.fromEntries(counts.rows.map((r) => [r.status, r.n])),
    };
  });

  // Pass or fail for the whole run, decided on the server. CI uses this instead of counting captures itself.
  app.get('/api/runs/:id/verdict', async (req) => {
    const { id } = req.params as { id: string };
    return (await runVerdict(db, uuid.parse(id))) ?? notFound();
  });

  app.post('/api/runs/:id/cancel', async (req) => {
    const { id } = req.params as { id: string };
    await withTx(db, (tx) => cancelRun(tx, uuid.parse(id), reviewer(req)));
    return { ok: true };
  });

  app.post('/api/runs/:id/retry', async (req) => {
    const id = uuid.parse((req.params as { id: string }).id);
    return (await withTx(db, (tx) => retryRun(tx, id, reviewer(req)))) ?? notFound();
  });

  // ---------- Captures ----------
  app.get('/api/captures', async (req) => {
    const q = z.object({
      projectId: uuid.optional(),
      runId: uuid.optional(),
      scenarioId: uuid.optional(),
      status: z.string().optional(),
      reviewStatus: z.string().optional(),
      /** true: only captures of checkpoints that were set aside; false: only the others. */
      aside: z.enum(['true', 'false']).optional(),
      /** true: only captures that a retry has replaced. They are left out otherwise. */
      superseded: z.enum(['true', 'false']).default('false'),
      viewport: z.string().optional(),
      minMismatchPct: z.coerce.number().min(0).optional(),
      severity: z.enum(SEVERITIES).optional(),
      limit: z.coerce.number().int().min(1).max(500).default(100),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(req.query);
    const where: string[] = [];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replace('?', `$${params.length}`)); };
    if (q.projectId) add('p.id = ?', q.projectId);
    if (req.projects) add('p.id = ANY(?::uuid[])', req.projects);
    if (q.runId) add('c.run_id = ?', q.runId);
    // A run shows everything it captured; lists across runs leave out what has been archived.
    else where.push('s.archived_at IS NULL AND p.archived_at IS NULL');
    if (q.scenarioId) add('s.id = ?', q.scenarioId);
    if (q.status) add('c.status = ?', q.status);
    if (q.reviewStatus) add('c.review_status = ?', q.reviewStatus);
    if (q.viewport) add('c.viewport = ?', q.viewport);
    where.push(q.superseded === 'true' ? 'c.superseded' : 'NOT c.superseded');
    if (q.aside) where.push(`c.aside IS ${q.aside === 'true' ? 'NOT ' : ''}NULL`);
    if (q.severity) add('c.severity = ?', q.severity);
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
              c.mismatch_pixels, c.mismatch_pct, c.raw_mismatch_pixels, c.regions, c.mask_regions, c.duration_ms, c.created_at, c.comparison->'alignment' AS alignment, c.comparison->'ignoreRegions' AS ignore_regions,
              cd.key, s.id AS scenario_id, s.name AS scenario_name, s.tags, p.id AS project_id, p.name AS project_name,
              i.status AS item_status, i.error AS item_error, c.stability->>'reason' AS unstable_reason,
              c.baseline, c.change_signature, r.branch, r.baseline_branch, c.severity, c.component, c.aside, c.superseded, i.retry,
              c.explanation->'changes'->0->>'detail' AS change_detail, c.explanation->'changes'->0->>'element' AS change_element,
              -- A branch without its own reference is still measured against what it was compared with.
              COALESCE(h.current_revision, CASE WHEN r.baseline_branch <> '' THEN c.reference_revision END) AS head_revision,
              COALESCE(h.current_sha256, CASE WHEN r.baseline_branch <> '' THEN c.reference_sha256 END) AS head_sha256
         FROM captures c
         JOIN runs r ON r.id = c.run_id
         LEFT JOIN reference_heads h ON h.capture_definition_id = c.capture_definition_id AND h.viewport = c.viewport
              AND h.browser_key = c.browser_key AND h.branch = r.baseline_branch AND (h.branch = '' OR h.current_revision > 0)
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
      // Named apart, because `environment` below is the one the run was started for.
      `SELECT c.*, c.environment AS capture_environment, cd.key, s.id AS scenario_id, s.name AS scenario_name, p.name AS project_name,
              i.diagnostics, i.status AS item_status, i.error AS item_error, r.environment, r.base_url,
              (SELECT v.browser_version FROM reference_revisions v WHERE v.head_id = c.reference_head_id AND v.revision = c.reference_revision) AS reference_browser_version,
              (SELECT v.environment FROM reference_revisions v WHERE v.head_id = c.reference_head_id AND v.revision = c.reference_revision) AS reference_environment
         FROM captures c
         JOIN run_items i ON i.id = c.run_item_id
         JOIN runs r ON r.id = c.run_id
         JOIN capture_definitions cd ON cd.id = c.capture_definition_id
         JOIN scenarios s ON s.id = cd.scenario_id JOIN projects p ON p.id = s.project_id
        WHERE c.id = $1`,
      [id],
    );
    if (!res.rows[0]) return notFound();
    const { reference_environment: made, ...row } = res.rows[0];
    return { ...row, environment_changes: environmentChanges(made, row.capture_environment) };
  });

  // Areas of a checkpoint that later runs do not compare, drawn on one of its captures.
  app.get('/api/captures/:id/ignored-areas', async (req) => (await areasForCapture(db, uuid.parse((req.params as { id: string }).id))) ?? notFound());
  app.post('/api/captures/:id/ignored-areas', async (req) => {
    const pixels = z.number().int().min(0).max(100_000);
    const area = z.object({ x: pixels, y: pixels, width: pixels.min(1), height: pixels.min(1), reason: z.string().trim().max(300).default('') }).parse(req.body);
    return (await addIgnoredArea(db, uuid.parse((req.params as { id: string }).id), area, reviewer(req))) ?? notFound();
  });
  app.delete('/api/ignored-areas/:id', async (req) => {
    return (await removeIgnoredArea(db, uuid.parse((req.params as { id: string }).id), reviewer(req))) ? { ok: true } : notFound();
  });

  // How strictly the checkpoint of a capture is compared, and whether it counts at the moment.
  const captureOf = (req: { params: unknown }) => uuid.parse((req.params as { id: string }).id);
  app.get('/api/captures/:id/checkpoint', async (req) => (await settingsForCapture(db, captureOf(req))) ?? notFound());
  app.put('/api/captures/:id/limits', async (req) => {
    const body = z.object({
      maxMismatchPct: z.number().min(0).max(100).nullable(), colorThreshold: z.number().min(0).max(1).nullable(), reason: z.string().trim().max(300).default(''),
    }).parse(req.body);
    return (await setLimits(db, captureOf(req), body, reviewer(req))) ?? notFound();
  });
  app.put('/api/captures/:id/aside', async (req) => {
    const body = z.object({ until: z.iso.date(), reason: z.string().trim().max(300) }).parse(req.body);
    return (await setAside(db, captureOf(req), body, reviewer(req))) ?? notFound();
  });
  app.delete('/api/captures/:id/aside', async (req) => (await setAside(db, captureOf(req), null, reviewer(req))) ?? notFound());
  // Changes the scenario's script, so it needs an editor.
  app.post('/api/captures/:id/mask', async (req) => {
    const { selector } = z.object({ selector: z.string().min(1).max(500) }).parse(req.body);
    return (await maskUnstable(db, config, captureOf(req), selector, reviewer(req))) ?? notFound();
  });

  // UI clean-up prompt for a capture. mode=ai sends the screenshot to Claude (server-side); mode=template needs no network.
  // Claude analysis costs money: it needs editor, reviewer or admin, is capped per rolling day across the server,
  // and each capture's result is cached so reopening the dialog does not call again.
  const aiUsedToday = async () => (await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM audit_events
      WHERE action = 'capture.ui_prompt' AND created_at > now() - interval '24 hours'`,
  )).rows[0].n;
  const aiRoleOk = (role: string) => role !== 'viewer';

  app.get('/api/ai', async (req) => {
    const used = await aiUsedToday();
    return {
      available: (Boolean(deps.aiClient) || aiAvailable()) && config.aiDailyLimit > 0,
      model: UI_PROMPT_MODEL,
      dailyLimit: config.aiDailyLimit,
      usedToday: used,
      allowed: aiRoleOk(req.role),
    };
  });

  app.post('/api/captures/:id/ui-prompt', async (req, reply) => {
    const { id } = req.params as { id: string };
    uuid.parse(id);
    const body = z.object({
      mode: z.enum(['template', 'ai']).default('template'),
      /** Ask Claude again even when a cached result exists. */
      refresh: z.boolean().default(false),
    }).parse(req.body ?? {});
    const res = await db.query(
      `SELECT c.status, c.viewport, c.width, c.height, c.reference_width, c.reference_height, c.mismatch_pct, c.mismatch_pixels, c.regions, c.mask_regions, c.comparison->'alignment' AS alignment,
              c.current_sha256, c.reference_sha256, c.diff_sha256, c.review_comment,
              cd.key, s.name AS scenario_name, p.name AS project_name, r.environment, r.base_url, c.environment AS screen
         FROM captures c
         JOIN runs r ON r.id = c.run_id
         JOIN capture_definitions cd ON cd.id = c.capture_definition_id
         JOIN scenarios s ON s.id = cd.scenario_id JOIN projects p ON p.id = s.project_id
        WHERE c.id = $1`,
      [id],
    );
    if (!res.rows[0]) return notFound();
    if (body.mode === 'ai') {
      if (!aiRoleOk(req.role)) {
        return reply.code(403).send({ error: 'forbidden', message: 'Claude analysis needs the editor, reviewer or admin role' });
      }
      if (!body.refresh) {
        const cached = await db.query<{ prompt: string; model: string; created_at: Date; created_by: string }>(
          'SELECT prompt, model, created_at, created_by FROM ui_prompt_cache WHERE capture_id = $1', [id],
        );
        const c = cached.rows[0];
        if (c) return { mode: 'ai', prompt: c.prompt, model: c.model, cachedAt: new Date(c.created_at).toISOString(), cachedBy: c.created_by };
      }
      const used = await aiUsedToday();
      if (used >= config.aiDailyLimit) {
        const result = await generateUiPrompt(res.rows[0], 'template', { store });
        return {
          ...result,
          fallbackReason: config.aiDailyLimit === 0
            ? 'Claude analysis is turned off on this server (AI_DAILY_LIMIT=0)'
            : `the server's daily limit of ${config.aiDailyLimit} analyses is used up (AI_DAILY_LIMIT); try again later`,
        };
      }
    }
    const result = await generateUiPrompt(res.rows[0], body.mode, { store, client: deps.aiClient });
    if (result.mode === 'ai') {
      await audit(db, reviewer(req), 'capture.ui_prompt', `capture:${id}`, { model: result.model });
      await db.query(
        `INSERT INTO ui_prompt_cache (capture_id, prompt, model, created_by) VALUES ($1, $2, $3, $4)
         ON CONFLICT (capture_id) DO UPDATE SET prompt = EXCLUDED.prompt, model = EXCLUDED.model,
           created_by = EXCLUDED.created_by, created_at = now()`,
        [id, result.prompt, result.model ?? UI_PROMPT_MODEL, reviewer(req)],
      );
    }
    return result;
  });

  app.post('/api/captures/review', async (req) => {
    const body = z.object({
      captureIds: z.array(uuid).min(1).max(1000),
      decision: z.enum(['approved', 'rejected', 'pending']),
      comment: z.string().max(2000).default(''),
      /** The decision each capture had when the reviewer looked. When one has changed, nothing is stored (409). */
      expected: z.record(uuid, z.enum(['pending', 'approved', 'rejected', 'promoted'])).optional(),
    }).parse(req.body);
    return { updated: await reviewCaptures(db, { ...body, reviewer: reviewer(req) }) };
  });

  // ---------- Promotion and references ----------
  app.post('/api/promotions/preview', async (req) => {
    const body = z.object({ captureIds: z.array(uuid).min(1).max(1000) }).parse(req.body);
    const items = await previewPromotion(db, body.captureIds);
    return { items, eligibleCount: items.filter((i) => i.eligible).length };
  });

  app.post('/api/promotions', async (req) => {
    const body = z.object({
      items: z.array(z.object({
        captureId: uuid, expectedRevision: z.number().int().min(0),
        /** The decision the reviewer saw. Refused with 409 when it has changed. */
        expectedReview: z.enum(['pending', 'approved', 'rejected']).optional(),
      })).min(1).max(1000),
      comment: z.string().max(2000).default(''),
      /** Required to replace a reference with an image from another browser, screen or set of fonts. The preview lists the differences. */
      acceptEnvironmentChange: z.boolean().default(false),
    }).parse(req.body);
    const promoted = await promoteCaptures(db, { ...body, reviewer: reviewer(req), verify: (sha) => store.read(sha) });
    return { promoted };
  });

  app.get('/api/references', async (req) => {
    const q = z.object({ projectId: uuid.optional(), scenarioId: uuid.optional(), allBranches: z.enum(['true', 'false']).default('false') }).parse(req.query);
    const res = await db.query(
      `SELECT h.id, h.branch, h.viewport, h.browser_key, h.current_revision, h.current_sha256, h.updated_at, h.retired_at, h.retired_by,
              cd.key, s.id AS scenario_id, s.name AS scenario_name, p.id AS project_id, p.name AS project_name
         FROM reference_heads h
         JOIN capture_definitions cd ON cd.id = h.capture_definition_id
         JOIN scenarios s ON s.id = cd.scenario_id JOIN projects p ON p.id = s.project_id
        WHERE ($1::uuid IS NULL OR p.id = $1) AND ($2::uuid IS NULL OR s.id = $2) AND s.archived_at IS NULL AND p.archived_at IS NULL
          AND (h.branch = '' OR $3) AND ($4::uuid[] IS NULL OR p.id = ANY($4))
        ORDER BY s.name, cd.key, h.viewport, h.branch`,
      [q.projectId ?? null, q.scenarioId ?? null, q.allBranches === 'true', req.projects],
    );
    const tables = new Map((await db.query<{ id: string; data: ScenarioTable }>(
      'SELECT id, data FROM scenarios WHERE id = ANY($1) AND data IS NOT NULL', [[...new Set(res.rows.map((h) => h.scenario_id))]])).rows.map((s) => [s.id, s.data]));
    return res.rows.map((h) => ({ ...h, row_key: splitKey(h.key, tables.get(h.scenario_id) ?? null).row }));
  });

  // Checkpoints that appear in runs, with whether any reference exists for them. Covers checkpoints that were never promoted.
  app.get('/api/references/coverage', async (req) => {
    const res = await db.query(
      `SELECT p.name AS project_name, s.name AS scenario_name, cd.key, c.viewport, c.browser_key,
              max(c.created_at) AS last_seen,
              COALESCE(max(h.current_revision), 0) AS current_revision,
              count(*)::int AS captures
         FROM captures c
         JOIN capture_definitions cd ON cd.id = c.capture_definition_id
         JOIN scenarios s ON s.id = cd.scenario_id JOIN projects p ON p.id = s.project_id
         LEFT JOIN reference_heads h ON h.capture_definition_id = c.capture_definition_id
              AND h.viewport = c.viewport AND h.browser_key = c.browser_key AND h.branch = ''
        WHERE EXISTS (SELECT 1 FROM runs r WHERE r.id = c.run_id AND r.baseline_branch = '') AND s.archived_at IS NULL AND p.archived_at IS NULL
          AND ($1::uuid[] IS NULL OR p.id = ANY($1))
        GROUP BY p.name, s.name, cd.key, c.viewport, c.browser_key
        ORDER BY p.name, s.name, cd.key, c.viewport`,
      [req.projects],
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

  // Retire pages that were removed on purpose, or bring them back.
  app.post('/api/references/retirement', async (req) => {
    const body = z.object({
      headIds: z.array(uuid).min(1).max(1000),
      retired: z.boolean(),
      /** The run whose result this is about. When it ran for a branch, only that branch is affected. */
      runId: uuid.optional(),
      comment: z.string().max(2000).default(''),
    }).parse(req.body);
    return setRetired(db, { ...body, reviewer: req.actor });
  });

  app.post('/api/references/:headId/rollback', async (req) => {
    const { headId } = req.params as { headId: string };
    uuid.parse(headId);
    const body = z.object({
      toRevision: z.number().int().min(1),
      expectedRevision: z.number().int().min(0),
      comment: z.string().max(2000).default(''),
    }).parse(req.body);
    return rollbackReference(db, { headId, ...body, reviewer: reviewer(req), verify: (sha) => store.read(sha) });
  });

  // Reads every current reference image and checks it, now rather than at the next daily check.
  app.post('/api/maintenance/integrity', async (req) => {
    const result = await brokenReferences(db, (sha) => store.read(sha));
    await audit(db, reviewer(req), 'reference.verify', 'references', { checked: result.checked, broken: result.broken.length });
    return result;
  });

  // ---------- Artifacts ----------
  app.get('/api/artifacts/:sha256', async (req, reply) => {
    const { sha256 } = req.params as { sha256: string };
    if (!/^[0-9a-f]{64}$/.test(sha256)) return notFound();
    const bytes = await store.read(sha256);
    // Recorded pages are stored next to the images, but are not offered here.
    const jpeg = bytes.length > 3 && bytes.readUIntBE(0, 3) === JPEG_SIGNATURE;
    if (!jpeg && (bytes.length < 4 || bytes.readUInt32BE(0) !== PNG_SIGNATURE)) return notFound();
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    reply.type(jpeg ? 'image/jpeg' : 'image/png');
    return bytes;
  });

  // Thumbnails for lists: the Review Queue loads these instead of full-resolution screenshots.
  app.get('/api/artifacts/:sha256/thumb', async (req, reply) => {
    const { sha256 } = req.params as { sha256: string };
    if (!/^[0-9a-f]{64}$/.test(sha256)) return notFound();
    const { w } = z.object({ w: z.coerce.number().int().min(32).max(512).default(192) }).parse(req.query);
    const bytes = await store.readThumb(sha256, w);
    reply.header('Cache-Control', 'private, max-age=31536000, immutable');
    reply.type('image/webp');
    return bytes;
  });

  app.get('/api/audit', async (req) => {
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).default(100) }).parse(req.query);
    return (await db.query('SELECT * FROM audit_events ORDER BY id DESC LIMIT $1', [q.limit])).rows;
  });

}

function notFound(): never {
  const err = new Error('not found') as Error & { statusCode: number };
  err.statusCode = 404;
  throw err;
}
