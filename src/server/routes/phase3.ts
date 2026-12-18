import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import { StepSchema } from '../../shared/steps.js';
import { withDefaults } from './schemas.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { audit, ValidationError } from '../services/references.js';
import { applyRetention, planRetention } from '../services/retention.js';
import { exportProject, importProject } from '../services/exchange.js';

const uuid = z.string().uuid();
const STEP_GROUP_NAME = /^[A-Za-z0-9 _.-]{1,80}$/;
const notFound = () => { throw Object.assign(new Error('not found'), { statusCode: 404 }); };

/** Dashboard, schedules, step groups, retention, and project export/import. */
export function registerPhase3Routes(app: FastifyInstance, deps: { db: Db; store: ArtifactStore; config: Config }): void {
  const { db, store, config } = deps;

  // ---------- Dashboard ----------
  app.get('/api/dashboard', async () => {
    const projects = await db.query(
      `SELECT p.id, p.name,
         (SELECT coalesce(array_agg(k ORDER BY k), '{}') FROM jsonb_object_keys(p.settings->'environments') k) AS environments,
         (SELECT count(*)::int FROM scenarios s WHERE s.project_id = p.id) AS scenario_count,
         (SELECT count(*)::int FROM captures c JOIN runs r ON r.id = c.run_id
           WHERE r.project_id = p.id AND c.review_status = 'pending'
             AND c.status IN ('visual_change', 'missing_reference', 'unstable')) AS pending_review,
         (SELECT row_to_json(x) FROM (
            SELECT r.id, r.environment, r.status, r.requested_by, r.created_at, r.finished_at,
                   (SELECT count(*)::int FROM run_items i WHERE i.run_id = r.id) AS items,
                   (SELECT count(*)::int FROM captures c WHERE c.run_id = r.id
                      AND c.status IN ('visual_change', 'unstable', 'script_failure', 'infra_failure')) AS problems
            FROM runs r WHERE r.project_id = p.id ORDER BY r.created_at DESC LIMIT 1) x) AS last_run
       FROM projects p ORDER BY p.name`);
    const schedules = await db.query(
      `SELECT id, project_id, environment, interval_minutes, enabled, next_run_at, last_run_id
       FROM schedules ORDER BY created_at`);
    const recent = await db.query(
      `SELECT r.id, p.name AS project_name, r.environment, r.status, r.requested_by, r.created_at, r.finished_at,
              (SELECT count(*)::int FROM captures c WHERE c.run_id = r.id
                 AND c.status IN ('visual_change', 'unstable', 'script_failure', 'infra_failure')) AS problems
       FROM runs r JOIN projects p ON p.id = r.project_id ORDER BY r.created_at DESC LIMIT 10`);
    const byProject = new Map<string, unknown[]>();
    for (const s of schedules.rows) byProject.set(s.project_id, [...(byProject.get(s.project_id) ?? []), s]);
    return {
      projects: projects.rows.map((p) => ({ ...p, schedules: byProject.get(p.id) ?? [] })),
      recentRuns: recent.rows,
    };
  });

  // ---------- Schedules ----------
  app.get('/api/projects/:id/schedules', async (req) => {
    const { id } = req.params as { id: string };
    return (await db.query('SELECT * FROM schedules WHERE project_id = $1 ORDER BY created_at', [uuid.parse(id)])).rows;
  });

  app.post('/api/projects/:id/schedules', async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({
      environment: z.string().min(1),
      intervalMinutes: z.number().int().min(5).max(10080),
    }).parse(req.body);
    const proj = await db.query('SELECT settings FROM projects WHERE id = $1', [uuid.parse(id)]);
    if (!proj.rows[0]) return notFound();
    if (!withDefaults(proj.rows[0].settings).environments[body.environment]) {
      throw new ValidationError(`environment "${body.environment}" is not configured for this project`);
    }
    const row = await withTx(db, async (tx) => {
      const r = await tx.query(
        `INSERT INTO schedules (project_id, environment, interval_minutes, next_run_at, created_by)
         VALUES ($1, $2, $3, now(), $4) RETURNING *`,
        [id, body.environment, body.intervalMinutes, req.actor]);
      await audit(tx, req.actor, 'schedule.create', r.rows[0].id, { environment: body.environment, intervalMinutes: body.intervalMinutes });
      return r.rows[0];
    });
    reply.code(201);
    return row;
  });

  app.patch('/api/schedules/:id', async (req) => {
    const { id } = req.params as { id: string };
    const body = z.object({
      enabled: z.boolean().optional(),
      intervalMinutes: z.number().int().min(5).max(10080).optional(),
    }).parse(req.body);
    return withTx(db, async (tx) => {
      const cur = await tx.query('SELECT * FROM schedules WHERE id = $1 FOR UPDATE', [uuid.parse(id)]);
      if (!cur.rows[0]) return notFound();
      const enabled = body.enabled ?? cur.rows[0].enabled;
      const interval = body.intervalMinutes ?? cur.rows[0].interval_minutes;
      // Re-enabling starts the clock again, so a long-paused schedule does not fire a burst of catch-up runs.
      const reenabled = body.enabled === true && !cur.rows[0].enabled;
      const r = await tx.query(
        `UPDATE schedules SET enabled = $2, interval_minutes = $3::int,
           next_run_at = CASE WHEN $4::boolean THEN now() + ($3::int * interval '1 minute') ELSE next_run_at END
         WHERE id = $1 RETURNING *`,
        [id, enabled, interval, reenabled]);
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
    await withTx(db, async (tx) => {
      const cur = await tx.query('SELECT settings FROM projects WHERE id = $1 FOR UPDATE', [uuid.parse(id)]);
      if (!cur.rows[0]) return notFound();
      const settings = withDefaults(cur.rows[0].settings);
      if (!settings.stepGroups[body.name] && Object.keys(settings.stepGroups).length >= 100) {
        throw new ValidationError('a project can have at most 100 step groups');
      }
      settings.stepGroups[body.name] = body.steps;
      await tx.query('UPDATE projects SET settings = $2, updated_at = now() WHERE id = $1', [id, JSON.stringify(settings)]);
      await audit(tx, req.actor, 'step_group.save', `${id}:${body.name}`, { steps: body.steps.length });
    });
    reply.code(201);
    return { name: body.name, steps: body.steps.length };
  });

  app.delete('/api/projects/:id/step-groups/:name', async (req) => {
    const { id, name } = req.params as { id: string; name: string };
    return withTx(db, async (tx) => {
      const cur = await tx.query('SELECT settings FROM projects WHERE id = $1 FOR UPDATE', [uuid.parse(id)]);
      if (!cur.rows[0]) return notFound();
      const settings = withDefaults(cur.rows[0].settings);
      if (!settings.stepGroups[name]) return notFound();
      delete settings.stepGroups[name];
      await tx.query('UPDATE projects SET settings = $2, updated_at = now() WHERE id = $1', [id, JSON.stringify(settings)]);
      await audit(tx, req.actor, 'step_group.delete', `${id}:${name}`, {});
      return { ok: true };
    });
  });

  // ---------- Retention (admin) ----------
  app.post('/api/retention/preview', async () => {
    const plan = await planRetention(db);
    return { runs: plan.runs.length, artifacts: plan.artifacts.length, bytes: plan.bytes, sampleRuns: plan.runs.slice(0, 20) };
  });

  app.post('/api/retention/apply', async (req) => {
    const plan = await applyRetention(db, store, req.actor);
    return { runs: plan.runs.length, artifacts: plan.artifacts.length, bytes: plan.bytes };
  });

  // ---------- Export / import ----------
  app.get('/api/projects/:id/export', async (req, reply) => {
    const { id } = req.params as { id: string };
    const bundle = await exportProject(db, store, config, uuid.parse(id));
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
