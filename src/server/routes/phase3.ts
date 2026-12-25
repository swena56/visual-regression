import { insights } from '../services/insights.js';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { runOutcomes } from '../services/verdict.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import { GROUP_NAME, StepSchema, type Step } from '../../shared/steps.js';
import { groupUsers, recompileGroupUsers } from './scenarios.js';
import { withDefaults } from './schemas.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { audit, ValidationError } from '../services/references.js';
import { startProblem, startsWith } from '../services/startGroup.js';
import { applyRetention, planRetention } from '../services/retention.js';
import { exportProject, importProject } from '../services/exchange.js';
import { validateCron } from '../services/cron.js';
import { notificationStatus, sendTest } from '../services/notifications.js';
import { maintenanceStatus } from '../services/maintenance.js';

const uuid = z.string().uuid();
const STEP_GROUP_NAME = GROUP_NAME;
const notFound = () => { throw Object.assign(new Error('not found'), { statusCode: 404 }); };

/** Dashboard, schedules, step groups, retention, and project export/import. */
export function registerPhase3Routes(app: FastifyInstance, deps: { db: Db; store: ArtifactStore; config: Config }): void {
  const { db, store, config } = deps;

  // ---------- Dashboard ----------
  app.get('/api/dashboard', async (req) => {
    const projects = await db.query(
      `SELECT p.id, p.name,
         (SELECT coalesce(array_agg(k ORDER BY k), '{}') FROM jsonb_object_keys(p.settings->'environments') k) AS environments,
         (SELECT count(*)::int FROM scenarios s WHERE s.project_id = p.id AND s.archived_at IS NULL) AS scenario_count,
         waiting.pending_review, waiting.review_run_id,
         (SELECT row_to_json(x) FROM (
            SELECT r.id, r.environment, r.status, r.requested_by, r.created_at, r.finished_at,
                   (SELECT count(*)::int FROM run_items i WHERE i.run_id = r.id AND NOT i.superseded) AS items
            FROM runs r WHERE r.project_id = p.id ORDER BY r.created_at DESC LIMIT 1) x) AS last_run
       FROM projects p,
            -- What waits for review, and the newest run it is in: the last run may cover other pages.
            LATERAL (SELECT count(*)::int AS pending_review, (array_agg(latest.run_id ORDER BY latest.created_at DESC))[1] AS review_run_id FROM (
            SELECT DISTINCT ON (r.baseline_branch, c.capture_definition_id, c.viewport, c.browser_key) c.review_status, c.status, c.aside, c.run_id, r.created_at
              FROM captures c JOIN runs r ON r.id = c.run_id
              JOIN capture_definitions d ON d.id = c.capture_definition_id JOIN scenarios s ON s.id = d.scenario_id
             WHERE r.project_id = p.id AND s.archived_at IS NULL AND NOT c.superseded
               -- Branches are merged or abandoned sooner or later; old ones no longer wait for anyone.
               AND (r.baseline_branch = '' OR r.created_at > now() - interval '14 days')
             ORDER BY r.baseline_branch, c.capture_definition_id, c.viewport, c.browser_key, c.created_at DESC, c.id DESC) latest
           WHERE latest.review_status = 'pending' AND latest.aside IS NULL
             AND latest.status IN ('visual_change', 'missing_reference', 'unstable')) waiting
      WHERE p.archived_at IS NULL AND ($1::uuid[] IS NULL OR p.id = ANY($1)) ORDER BY p.name`, [req.projects]);
    const schedules = await db.query(
      `SELECT id, project_id, environment, interval_minutes, cron, timezone, enabled, next_run_at, last_run_id, last_attempt_at, last_error
       FROM schedules ORDER BY created_at`);
    const recent = await db.query(
      `SELECT r.id, p.name AS project_name, r.environment, r.status, r.requested_by, r.created_at, r.finished_at
       FROM runs r JOIN projects p ON p.id = r.project_id WHERE ($1::uuid[] IS NULL OR p.id = ANY($1)) ORDER BY r.created_at DESC LIMIT 10`, [req.projects]);
    const byProject = new Map<string, unknown[]>();
    for (const s of schedules.rows) byProject.set(s.project_id, [...(byProject.get(s.project_id) ?? []), s]);
    const outcomes = await runOutcomes(db, [...recent.rows, ...projects.rows.flatMap((p) => p.last_run ?? [])].map((r) => r.id));
    const withOutcome = <T extends { id: string }>(r: T) => ({ ...r, ...outcomes.get(r.id) });
    return {
      projects: projects.rows.map((p) => ({ ...p, last_run: p.last_run && withOutcome(p.last_run), schedules: byProject.get(p.id) ?? [] })),
      recentRuns: recent.rows.map(withOutcome),
    };
  });

  // ---------- Insights ----------
  app.get('/api/projects/:id/insights', async (req, reply) => {
    const id = uuid.parse((req.params as { id: string }).id);
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(365).default(30) }).parse(req.query);
    if (!(await db.query('SELECT 1 FROM projects WHERE id = $1', [id])).rowCount) return reply.code(404).send({ error: 'not_found', message: 'not found' });
    return insights(db, id, days);
  });

  // ---------- Schedules ----------
  app.get('/api/projects/:id/schedules', async (req) => {
    const { id } = req.params as { id: string };
    return (await db.query('SELECT * FROM schedules WHERE project_id = $1 ORDER BY created_at', [uuid.parse(id)])).rows;
  });

  /** Checks a schedule's timing: exactly one of an interval or a cron expression (with a time zone). */
  const timing = (b: { intervalMinutes?: number | null; cron?: string | null; timezone?: string }) => {
    const hasCron = !!b.cron;
    const hasInterval = b.intervalMinutes != null;
    if (hasCron === hasInterval) throw new ValidationError('give either intervalMinutes or cron, not both');
    if (!hasCron) return { interval: b.intervalMinutes!, cron: null, timezone: b.timezone ?? 'UTC', next: null as Date | null };
    const timezone = b.timezone ?? 'UTC';
    let next: Date;
    try {
      next = validateCron(b.cron!, timezone);
    } catch (err) {
      throw new ValidationError(`cron: ${(err as Error).message}`);
    }
    return { interval: null, cron: b.cron!.trim().replace(/\s+/g, ' '), timezone, next };
  };
  const timingFields = {
    intervalMinutes: z.number().int().min(5).max(10080).nullable().optional(),
    cron: z.string().trim().min(1).max(200).nullable().optional(),
    timezone: z.string().trim().min(1).max(100).optional(),
  };

  app.post('/api/projects/:id/schedules', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ environment: z.string().min(1), ...timingFields }).parse(req.body);
    const t = timing(body);
    const proj = await db.query('SELECT settings FROM projects WHERE id = $1', [uuid.parse(id)]);
    if (!proj.rows[0]) return notFound();
    if (!withDefaults(proj.rows[0].settings).environments[body.environment]) {
      throw new ValidationError(`environment "${body.environment}" is not configured for this project`);
    }
    const row = await withTx(db, async (tx) => {
      // Interval schedules start right away; cron schedules wait for their first matching time.
      const r = await tx.query(
        `INSERT INTO schedules (project_id, environment, interval_minutes, cron, timezone, next_run_at, created_by)
         VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, now()), $7) RETURNING *`,
        [id, body.environment, t.interval, t.cron, t.timezone, t.next, req.actor]);
      await audit(tx, req.actor, 'schedule.create', r.rows[0].id,
        { environment: body.environment, intervalMinutes: t.interval, cron: t.cron, timezone: t.timezone });
      return r.rows[0];
    });
    reply.code(201);
    return row;
  });

  app.patch('/api/schedules/:id', async (req) => {
    const { id } = req.params as { id: string };
    const body = z.object({ enabled: z.boolean().optional(), ...timingFields }).parse(req.body);
    return withTx(db, async (tx) => {
      const cur = await tx.query('SELECT * FROM schedules WHERE id = $1 FOR UPDATE', [uuid.parse(id)]);
      if (!cur.rows[0]) return notFound();
      const c = cur.rows[0];
      const timingChanged = body.intervalMinutes !== undefined || body.cron !== undefined || body.timezone !== undefined;
      // Switching kind: a new cron clears the interval and the other way round, unless both are given.
      const t = timing({
        intervalMinutes: body.intervalMinutes !== undefined ? body.intervalMinutes : (body.cron ? null : c.interval_minutes),
        cron: body.cron !== undefined ? body.cron : (body.intervalMinutes != null ? null : c.cron),
        timezone: body.timezone ?? c.timezone,
      });
      const enabled = body.enabled ?? c.enabled;
      // Re-enabling starts the clock again, so a long-paused schedule does not fire a burst of catch-up runs.
      const restart = (body.enabled === true && !c.enabled) || timingChanged;
      const next = t.next ?? new Date(Date.now() + t.interval! * 60_000);
      const r = await tx.query(
        `UPDATE schedules SET enabled = $2, interval_minutes = $3, cron = $4, timezone = $5,
           next_run_at = CASE WHEN $6::boolean THEN $7::timestamptz ELSE next_run_at END
         WHERE id = $1 RETURNING *`,
        [id, enabled, t.interval, t.cron, t.timezone, restart, next]);
      await audit(tx, req.actor, 'schedule.update', id, body);
      return r.rows[0];
    });
  });

  app.delete('/api/schedules/:id', async (req) => {
    const { id } = req.params as { id: string };
    return withTx(db, async (tx) => {
      const r = await tx.query('DELETE FROM schedules WHERE id = $1 RETURNING id', [uuid.parse(id)]);
      if (!r.rowCount) return notFound();
      await audit(tx, req.actor, 'schedule.delete', id, {});
      return { ok: true };
    });
  });

  // ---------- Step groups (reusable steps, copied into a scenario when inserted) ----------
  app.post('/api/projects/:id/step-groups', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({
      name: z.string().regex(STEP_GROUP_NAME, 'use letters, numbers, spaces, dots, dashes or underscores'),
      steps: z.array(StepSchema).min(1).max(100),
    }).parse(req.body);
    if (body.steps.some((st) => st.type === 'useGroup')) {
      throw new ValidationError('a step group cannot link to another group; insert that group as a copy first');
    }
    let groups: Record<string, Step[]> = {};
    await withTx(db, async (tx) => {
      const cur = await tx.query('SELECT settings FROM projects WHERE id = $1 FOR UPDATE', [uuid.parse(id)]);
      if (!cur.rows[0]) return notFound();
      const settings = withDefaults(cur.rows[0].settings);
      if (!settings.stepGroups[body.name] && Object.keys(settings.stepGroups).length >= 100) {
        throw new ValidationError('a project can have at most 100 step groups');
      }
      const starts = await startsWith(tx, id, body.name);
      const problem = starts.length ? startProblem(body.name, body.steps) : null;
      if (problem) throw new ValidationError(`${starts.join(', ')} ${starts.length === 1 ? 'starts' : 'start'} with this group, so it cannot take captures`);
      settings.stepGroups[body.name] = body.steps;
      groups = settings.stepGroups;
      await tx.query('UPDATE projects SET settings = $2, updated_at = now() WHERE id = $1', [id, JSON.stringify(settings)]);
      await audit(tx, req.actor, 'step_group.save', `${id}:${body.name}`, { steps: body.steps.length });
    });
    // Scenarios that link to this group get its new steps (each as a new script revision).
    const recompiled = await recompileGroupUsers(db, config, id, body.name, groups, req.actor);
    reply.code(201);
    return { name: body.name, steps: body.steps.length, ...recompiled };
  });

  app.delete('/api/projects/:id/step-groups/:name', async (req) => {
    const { id, name } = req.params as { id: string; name: string };
    return withTx(db, async (tx) => {
      const cur = await tx.query('SELECT settings FROM projects WHERE id = $1 FOR UPDATE', [uuid.parse(id)]);
      if (!cur.rows[0]) return notFound();
      const settings = withDefaults(cur.rows[0].settings);
      if (!settings.stepGroups[name]) return notFound();
      const users = await groupUsers(db, config, id, name);
      if (users.length) throw new ValidationError(`group "${name}" is linked from ${users.join(', ')}; unlink it there first`);
      const starts = await startsWith(tx, id, name);
      if (starts.length) throw new ValidationError(`${starts.join(', ')} ${starts.length === 1 ? 'starts' : 'start'} with the group "${name}"; choose another start there first`);
      delete settings.stepGroups[name];
      await tx.query('UPDATE projects SET settings = $2, updated_at = now() WHERE id = $1', [id, JSON.stringify(settings)]);
      await audit(tx, req.actor, 'step_group.delete', `${id}:${name}`, {});
      return { ok: true };
    });
  });

  // ---------- Retention (admin) ----------
  app.get('/api/maintenance', async () => maintenanceStatus({ db, config }));
  app.get('/api/notifications', async () => notificationStatus(db, config));
  app.post('/api/notifications/test', async (req) => {
    if (!config.notifyWebhookUrl) throw new ValidationError('notifications are off; set NOTIFY_WEBHOOK_URL on the server');
    const error = await sendTest(config, req.actor);
    return { sent: !error, error };
  });

  app.post('/api/retention/preview', async () => {
    const plan = await planRetention(db);
    const byProject = new Map<string, { project: string; runs: number; oldest: string; newest: string }>();
    for (const r of plan.runs) {
      const p = byProject.get(r.project);
      if (!p) byProject.set(r.project, { project: r.project, runs: 1, oldest: r.finishedAt, newest: r.finishedAt });
      else { p.runs++; if (r.finishedAt < p.oldest) p.oldest = r.finishedAt; if (r.finishedAt > p.newest) p.newest = r.finishedAt; }
    }
    return {
      runs: plan.runs.length, artifacts: plan.artifacts.length, bytes: plan.bytes,
      projects: [...byProject.values()].sort((a, b) => b.runs - a.runs || a.project.localeCompare(b.project)),
      sampleRuns: plan.runs.slice(0, 20),
    };
  });

  app.post('/api/retention/apply', async (req) => {
    const plan = await applyRetention(db, store, req.actor);
    return { runs: plan.runs.length, artifacts: plan.artifacts.length, bytes: plan.bytes };
  });

  // ---------- Export / import ----------
  app.get('/api/projects/:id/export', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { includeEnv } = z.object({ includeEnv: z.enum(['true', 'false']).default('false') }).parse(req.query);
    if (includeEnv === 'true' && req.role !== 'admin') {
      return reply.code(403).send({ error: 'forbidden', message: 'exporting variable values needs the admin role' });
    }
    const bundle = await exportProject(db, store, config, uuid.parse(id), { includeEnvValues: includeEnv === 'true' });
    if (!bundle) return notFound();
    const name = bundle.project.name.replace(/[^A-Za-z0-9_.-]+/g, '-');
    reply.header('Content-Disposition', `attachment; filename="${name}.vr-project.json"`);
    reply.type('application/json');
    return bundle;
  });

  app.post('/api/projects/import', { bodyLimit: 200 * 1024 * 1024 }, async (req, reply) => {
    const result = await importProject(db, store, config, req.body, req.actor);
    reply.code(201);
    return result;
  });
}
