import { mkdtemp, readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { config as baseConfig, type Config } from '../src/server/config.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';
import { buildApp } from '../src/server/app.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { generateToken, hashToken } from '../src/server/security/auth.js';
import { runDueSchedules } from '../src/server/services/schedules.js';
import { planRetention, applyRetention } from '../src/server/services/retention.js';
import { backupTo, restoreFrom } from '../src/server/services/backup.js';
import { artifact, headAt, seedRun, capture as insertCapture } from './helpers/fixtures.js';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { encryptSecret } from '../src/server/security/secrets.js';

let t: TestDatabase;
let t2: TestDatabase;
let app: FastifyInstance;
let cfg: Config;
let store: ArtifactStore;
let dataDir: string;
let scriptsDir: string;
const db = () => t.db;

async function insertToken(name: string, role: string, actor = 'test'): Promise<string> {
  const token = generateToken();
  await db().query('INSERT INTO api_tokens (name, role, token_hash, created_by) VALUES ($1, $2, $3, $4)', [name, role, hashToken(token), actor]);
  return token;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const json = (r: { body: string }) => (r.body ? JSON.parse(r.body) : null);
/** Admin token for the suite; set once access control is switched on. Later tests send it automatically. */
let ADMIN = '';
const inj = (o: { method: string; url: string; payload?: unknown; headers?: Record<string, string> }) =>
  app.inject({ ...o, headers: { ...(ADMIN ? bearer(ADMIN) : {}), ...(o.headers ?? {}) } });

beforeAll(async () => {
  process.env.SECRET_KEY = 'phase3-test-secret-key-0123456789';
  t = await startTestDatabase();
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-p3-'));
  scriptsDir = path.join(dataDir, 'scripts');
  await mkdir(scriptsDir, { recursive: true });
  cfg = { ...baseConfig, dataDir, scriptsDir, staticDir: path.join(dataDir, 'no-client') };
  store = new ArtifactStore(dataDir);
  await store.init();
  app = await buildApp({ db: db(), store, config: cfg, recorder: new RecorderManager(1) });
}, 240_000);

afterAll(async () => {
  await app?.close();
  await t?.stop();
  await t2?.stop();
});

describe('access control', () => {
  let projectId: string;

  it('refuses a first token that could not manage access', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/tokens', payload: { name: 'ci-first', role: 'editor' } });
    expect(r.statusCode).toBe(400);
    expect(json(r).message).toMatch(/has to be an admin token/);
    expect(json(await app.inject({ method: 'GET', url: '/api/session' })).authRequired).toBe(false);
  });

  it('stays open for local use until the first token exists', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'Access Demo', settings: {} }, headers: { 'x-reviewer': 'alice' } });
    expect(r.statusCode).toBe(201);
    projectId = json(r).id;
    const session = json(await app.inject({ method: 'GET', url: '/api/session' }));
    expect(session).toMatchObject({ authRequired: false, role: 'admin' });
  });

  it('requires a token for every API route once one exists, and enforces roles', async () => {
    const viewer = await insertToken('dash-viewer', 'viewer');
    const editor = await insertToken('ci-editor', 'editor');
    const reviewer = await insertToken('lead-reviewer', 'reviewer');
    ADMIN = await insertToken('ops-admin', 'admin');
    const admin = ADMIN;

    expect((await app.inject({ method: 'GET', url: '/api/projects' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/health' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: bearer(viewer) })).statusCode).toBe(200);

    expect((await app.inject({ method: 'POST', url: '/api/projects', headers: bearer(viewer), payload: { name: 'nope' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/projects', headers: bearer(editor), payload: { name: 'Editor Project' } })).statusCode).toBe(201);
    // Promotion needs the reviewer role; an editor is refused.
    expect((await app.inject({ method: 'POST', url: '/api/promotions', headers: bearer(editor), payload: {} })).statusCode).toBe(403);
    // Token administration is admin-only.
    expect((await app.inject({ method: 'GET', url: '/api/tokens', headers: bearer(reviewer) })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: '/api/tokens', headers: bearer(admin) })).statusCode).toBe(200);
  });

  it('signs in with a cookie session, and signs out', async () => {
    const admin = await insertToken('cookie-admin', 'admin');
    const login = await app.inject({ method: 'POST', url: '/api/session', payload: { token: admin } });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']);
    expect(cookie).toMatch(/vr_session=.*HttpOnly.*SameSite=Strict/);
    const cookieValue = cookie.split(';')[0];
    const viaCookie = await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie: cookieValue } });
    expect(viaCookie.statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/session', payload: { token: 'vrt_not-a-real-token-here' } })).statusCode).toBe(401);
  });

  it('refuses revoked tokens and never revokes the last admin', async () => {
    const temp = await insertToken('temp-viewer', 'viewer');
    const tempId = (await db().query("SELECT id FROM api_tokens WHERE name = 'temp-viewer'")).rows[0].id;
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: bearer(temp) })).statusCode).toBe(200);
    const revoke = await app.inject({ method: 'DELETE', url: `/api/tokens/${tempId}`, headers: bearer(ADMIN) });
    expect(revoke.statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: bearer(temp) })).statusCode).toBe(401);

    // Leave exactly one active admin, then try to revoke it.
    const solo = await insertToken('solo-admin', 'admin');
    const soloId = (await db().query("SELECT id FROM api_tokens WHERE name = 'solo-admin'")).rows[0].id;
    await db().query("UPDATE api_tokens SET revoked_at = now() WHERE role = 'admin' AND name <> 'solo-admin'");
    const refused = await app.inject({ method: 'DELETE', url: `/api/tokens/${soloId}`, headers: bearer(solo) });
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toMatch(/last active admin/);
    // Restore the suite's admin for the remaining tests.
    await db().query("UPDATE api_tokens SET revoked_at = NULL WHERE role = 'admin'");
    ADMIN = solo;
  });

  it('creates tokens through the API and shows the raw token once', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/tokens', headers: bearer(ADMIN), payload: { name: 'ci-pipeline', role: 'editor' } });
    expect(r.statusCode).toBe(201);
    const body = json(r);
    expect(body.token).toMatch(/^vrt_/);
    const list = json(await app.inject({ method: 'GET', url: '/api/tokens', headers: bearer(ADMIN) }));
    expect(JSON.stringify(list)).not.toContain(body.token);
    expect(projectId).toBeTruthy();
  });

  it('expires tokens: they stop working, the cookie never outlives them, and expiry never reopens the server', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/tokens', headers: bearer(ADMIN), payload: { name: 'ci-short', role: 'viewer', expiresInDays: 7 } });
    expect(r.statusCode, r.body).toBe(201);
    const short = json(r);
    const days = (new Date(short.expires_at).getTime() - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7);
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: bearer(short.token) })).statusCode).toBe(200);

    // A session cookie for a token that expires in an hour lasts at most an hour.
    await db().query("UPDATE api_tokens SET expires_at = now() + interval '1 hour' WHERE id = $1", [short.id]);
    const login = await app.inject({ method: 'POST', url: '/api/session', payload: { token: short.token } });
    const maxAge = Number(/Max-Age=(\d+)/.exec(String(login.headers['set-cookie']))![1]);
    expect(maxAge).toBeGreaterThan(3500);
    expect(maxAge).toBeLessThanOrEqual(3600);

    await db().query("UPDATE api_tokens SET expires_at = now() - interval '1 minute' WHERE id = $1", [short.id]);
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: bearer(short.token) })).statusCode).toBe(401);
    const relogin = await app.inject({ method: 'POST', url: '/api/session', payload: { token: short.token } });
    expect(relogin.statusCode).toBe(401);
    expect(relogin.body).toMatch(/expired/);
    const listed = json(await app.inject({ method: 'GET', url: '/api/tokens', headers: bearer(ADMIN) }))
      .find((t: { id: string }) => t.id === short.id);
    expect(listed.expired).toBe(true);

    // Every token expired: access control stays on.
    await db().query("UPDATE api_tokens SET expires_at = now() - interval '1 minute' WHERE expires_at IS NULL");
    try {
      expect((await app.inject({ method: 'GET', url: '/api/projects' })).statusCode).toBe(401);
      expect(json(await app.inject({ method: 'GET', url: '/api/session' })).authRequired).toBe(true);
    } finally {
      await db().query("UPDATE api_tokens SET expires_at = NULL WHERE id <> $1", [short.id]);
    }
    const bad = await app.inject({ method: 'POST', url: '/api/tokens', headers: bearer(ADMIN), payload: { name: 'too-long', role: 'viewer', expiresInDays: 0 } });
    expect(bad.statusCode).toBe(400);
  });

});

describe('schedules', () => {
  it('creates a schedule, starts a run when it is due, and moves it forward', async () => {
    const p = await db().query("SELECT id FROM projects WHERE name = 'Access Demo'");
    const projectId = p.rows[0].id;
    await db().query(
      `UPDATE projects SET settings = jsonb_set(settings, '{environments}', '{"staging": {"baseUrl": "http://127.0.0.1:9"}}')
       WHERE id = $1`, [projectId]);
    const scen = await inj({ method: 'POST', url: `/api/projects/${projectId}/scenarios`, payload: { name: 'Home', scriptPath: 'home.mjs', viewports: ['desktop'], createTemplate: true } });
    expect(scen.statusCode, scen.body).toBe(201);

    const created = await inj({ method: 'POST', url: `/api/projects/${projectId}/schedules`, payload: { environment: 'staging', intervalMinutes: 60 } });
    expect(created.statusCode, created.body).toBe(201);
    const schedule = json(created);

    const started = await runDueSchedules(db(), 'test-browser');
    expect(started).toBe(1);
    const runs = await db().query("SELECT requested_by FROM runs WHERE project_id = $1", [projectId]);
    expect(runs.rows[0].requested_by).toMatch(/^schedule:/);
    const after = await db().query('SELECT next_run_at > now() AS future, last_run_id FROM schedules WHERE id = $1', [schedule.id]);
    expect(after.rows[0].future).toBe(true);
    expect(after.rows[0].last_run_id).not.toBeNull();

    // Not due again yet.
    expect(await runDueSchedules(db(), 'test-browser')).toBe(0);
  });

  it('skips paused schedules and does not catch up after re-enabling', async () => {
    const projectId = (await db().query("SELECT id FROM projects WHERE name = 'Access Demo'")).rows[0].id;
    const sched = json(await inj({ method: 'POST', url: `/api/projects/${projectId}/schedules`, payload: { environment: 'staging', intervalMinutes: 5 } }));
    const admin = ADMIN;
    const paused = await inj({ method: 'PATCH', url: `/api/schedules/${sched.id}`, headers: bearer(admin), payload: { enabled: false } });
    expect(paused.statusCode, paused.body).toBe(200);
    await db().query("UPDATE schedules SET next_run_at = now() - interval '1 day' WHERE id = $1", [sched.id]);
    expect(await runDueSchedules(db(), 'test-browser')).toBe(0);

    await inj({ method: 'PATCH', url: `/api/schedules/${sched.id}`, headers: bearer(admin), payload: { enabled: true } });
    const next = await db().query('SELECT next_run_at > now() AS future FROM schedules WHERE id = $1', [sched.id]);
    expect(next.rows[0].future).toBe(true);
    expect(await runDueSchedules(db(), 'test-browser')).toBe(0);
  });

  it('creates cron schedules in a time zone, fires them, and switches between cron and interval', async () => {
    const projectId = (await db().query("SELECT id FROM projects WHERE name = 'Access Demo'")).rows[0].id;
    const bad = await inj({ method: 'POST', url: `/api/projects/${projectId}/schedules`, headers: bearer(ADMIN), payload: { environment: 'staging', cron: '0 6 * *', timezone: 'UTC' } });
    expect(bad.statusCode).toBe(400);
    expect(json(bad).message).toMatch(/5 fields/);
    const badZone = await inj({ method: 'POST', url: `/api/projects/${projectId}/schedules`, headers: bearer(ADMIN), payload: { environment: 'staging', cron: '0 6 * * *', timezone: 'Mars/Olympus' } });
    expect(json(badZone).message).toMatch(/unknown time zone/);
    const both = await inj({ method: 'POST', url: `/api/projects/${projectId}/schedules`, headers: bearer(ADMIN), payload: { environment: 'staging', cron: '0 6 * * *', intervalMinutes: 60 } });
    expect(both.statusCode).toBe(400);
    const tooOften = await inj({ method: 'POST', url: `/api/projects/${projectId}/schedules`, headers: bearer(ADMIN), payload: { environment: 'staging', cron: '* * * * *' } });
    expect(json(tooOften).message).toMatch(/more often than every 5 minutes/);

    const created = await inj({ method: 'POST', url: `/api/projects/${projectId}/schedules`, headers: bearer(ADMIN), payload: { environment: 'staging', cron: '30  6 * * 1-5', timezone: 'Europe/Berlin' } });
    expect(created.statusCode, created.body).toBe(201);
    const s = json(created);
    expect(s).toMatchObject({ cron: '30 6 * * 1-5', timezone: 'Europe/Berlin', interval_minutes: null });
    // The first run waits for a matching time: 06:30 Berlin time on a weekday.
    const local = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23' }).format(new Date(s.next_run_at));
    expect(local).toMatch(/^(Mon|Tue|Wed|Thu|Fri) 06:30$/);

    await db().query("UPDATE schedules SET next_run_at = now() - interval '1 minute' WHERE id = $1", [s.id]);
    const before = (await db().query('SELECT count(*)::int AS n FROM runs WHERE project_id = $1', [projectId])).rows[0].n;
    await runDueSchedules(db(), 'test-browser');
    const after = await db().query('SELECT next_run_at, last_run_id FROM schedules WHERE id = $1', [s.id]);
    expect(after.rows[0].last_run_id).not.toBeNull();
    expect((await db().query('SELECT count(*)::int AS n FROM runs WHERE project_id = $1', [projectId])).rows[0].n).toBe(before + 1);
    expect(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Berlin', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(after.rows[0].next_run_at)).toBe('06:30');

    const toInterval = json(await inj({ method: 'PATCH', url: `/api/schedules/${s.id}`, headers: bearer(ADMIN), payload: { intervalMinutes: 120 } }));
    expect(toInterval).toMatchObject({ cron: null, interval_minutes: 120 });
    const toCron = json(await inj({ method: 'PATCH', url: `/api/schedules/${s.id}`, headers: bearer(ADMIN), payload: { cron: '0 0 1 * *', timezone: 'UTC' } }));
    expect(toCron).toMatchObject({ cron: '0 0 1 * *', interval_minutes: null, timezone: 'UTC' });
    expect(new Date(toCron.next_run_at).getUTCDate()).toBe(1);
    await inj({ method: 'DELETE', url: `/api/schedules/${s.id}`, headers: bearer(ADMIN) });
  });

  it('records why a scheduled start failed, and clears it after a successful start', async () => {
    const projectId = (await db().query("SELECT id FROM projects WHERE name = 'Access Demo'")).rows[0].id;
    const s = (await db().query(
      `INSERT INTO schedules (project_id, environment, interval_minutes, next_run_at, created_by)
       VALUES ($1, 'removed-env', 60, now() - interval '1 minute', 'test') RETURNING id`, [projectId])).rows[0];
    await runDueSchedules(db(), 'test-browser');
    const failed = json(await inj({ method: 'GET', url: '/api/dashboard' })).projects
      .flatMap((p: { schedules: { id: string }[] }) => p.schedules).find((x: { id: string }) => x.id === s.id);
    expect(failed.last_error).toMatch(/environment "removed-env" no longer exists/);
    expect(failed.last_attempt_at).toBeTruthy();

    await db().query("UPDATE schedules SET environment = 'staging', next_run_at = now() - interval '1 minute' WHERE id = $1", [s.id]);
    await runDueSchedules(db(), 'test-browser');
    expect((await db().query('SELECT last_error FROM schedules WHERE id = $1', [s.id])).rows[0].last_error).toBeNull();
    await db().query('DELETE FROM schedules WHERE id = $1', [s.id]);
  });

  it('rejects schedules for environments the project does not have', async () => {
    const projectId = (await db().query("SELECT id FROM projects WHERE name = 'Access Demo'")).rows[0].id;
    const r = await inj({ method: 'POST', url: `/api/projects/${projectId}/schedules`, payload: { environment: 'nowhere', intervalMinutes: 60 } });
    expect(r.statusCode).toBe(400);
  });

  it('shows projects, pending review, schedules and recent runs on the dashboard', async () => {
    const r = json(await inj({ method: 'GET', url: '/api/dashboard' }));
    const demo = r.projects.find((p: { name: string }) => p.name === 'Access Demo');
    expect(demo).toBeTruthy();
    expect(demo.schedules.length).toBeGreaterThan(0);
    expect(Array.isArray(r.recentRuns)).toBe(true);
  });
});

describe('step groups', () => {
  it('saves, validates, and deletes reusable step groups without losing them on settings save', async () => {
    const projectId = (await db().query("SELECT id FROM projects WHERE name = 'Access Demo'")).rows[0].id;
    const steps = [{ type: 'navigate', url: '/' }, { type: 'capture', key: 'header', fullPage: false, mask: [] }];
    const saved = await inj({ method: 'POST', url: `/api/projects/${projectId}/step-groups`, payload: { name: 'Open home', steps } });
    expect(saved.statusCode, saved.body).toBe(201);

    const bad = await inj({ method: 'POST', url: `/api/projects/${projectId}/step-groups`, payload: { name: 'bad/name', steps } });
    expect(bad.statusCode).toBe(400);
    const badStep = await inj({ method: 'POST', url: `/api/projects/${projectId}/step-groups`, payload: { name: 'ok', steps: [{ type: 'teleport' }] } });
    expect(badStep.statusCode).toBe(400);

    // A settings save that does not mention step groups must keep them.
    const current = json(await inj({ method: 'GET', url: `/api/projects/${projectId}` }));
    await inj({ method: 'PUT', url: `/api/projects/${projectId}/settings`, payload: { ...current.settings, stepGroups: {} } });
    const after = json(await inj({ method: 'GET', url: `/api/projects/${projectId}` }));
    expect(Object.keys(after.settings.stepGroups)).toContain('Open home');

    expect((await inj({ method: 'DELETE', url: `/api/projects/${projectId}/step-groups/Open%20home` })).statusCode).toBe(200);
  });
});

describe('retention', () => {
  it('deletes old finished runs and unreferenced images, but keeps runs that sourced a promoted reference', async () => {
    const projectId = (await db().query("SELECT id FROM projects WHERE name = 'Access Demo'")).rows[0].id;
    await db().query(`UPDATE projects SET settings = jsonb_set(settings, '{retentionDays}', '30') WHERE id = $1`, [projectId]);
    const scenario = (await db().query('SELECT id FROM scenarios WHERE project_id = $1 LIMIT 1', [projectId])).rows[0].id;
    const item = async (runId: string) => (await db().query(
      `INSERT INTO run_items (run_id, scenario_id, viewport, browser_key, status) VALUES ($1, $2, 'desktop', 'test-browser', 'done') RETURNING id`,
      [runId, scenario])).rows[0].id;
    const oldRun = (await db().query(
      `INSERT INTO runs (project_id, environment, base_url, status, requested_by, finished_at)
       VALUES ($1, 'staging', 'http://x', 'completed', 'test', now() - interval '60 days') RETURNING id`, [projectId])).rows[0].id;
    await item(oldRun);
    const promotedRun = (await db().query(
      `INSERT INTO runs (project_id, environment, base_url, status, requested_by, finished_at)
       VALUES ($1, 'staging', 'http://x', 'completed', 'test', now() - interval '60 days') RETURNING id`, [projectId])).rows[0].id;
    await item(promotedRun);
    const freshRun = (await db().query(
      `INSERT INTO runs (project_id, environment, base_url, status, requested_by, finished_at)
       VALUES ($1, 'staging', 'http://x', 'completed', 'test', now()) RETURNING id`, [projectId])).rows[0].id;

    // An image nothing references, old enough to be swept.
    const bytes = Buffer.from(`orphan-${Date.now()}`);
    const orphan = await store.put(bytes);
    await db().query(`INSERT INTO artifacts (sha256, size_bytes, created_at) VALUES ($1, $2, now() - interval '3 days') ON CONFLICT DO NOTHING`, [orphan.sha256, bytes.length]);

    // Provenance for a promoted reference points at promotedRun.
    const defId = (await db().query(
      `INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, 'kept') RETURNING id`, [scenario])).rows[0].id;
    // A real image on disk: export reads every referenced file.
    const kept = await store.put(Buffer.from(`kept-ref-${Date.now()}`));
    await db().query(`INSERT INTO artifacts (sha256, size_bytes) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [kept.sha256, kept.sizeBytes]);
    const sha = kept.sha256;
    const headId = await headAt(db(), defId, 'desktop', 1, sha);
    await db().query(
      `INSERT INTO reference_revisions (head_id, revision, kind, sha256, previous_revision, reviewer, comment, browser_key, viewport, script_revision, source_run_id)
       VALUES ($1, 1, 'promote', $2, 0, 'alice', '', 'test-browser', 'desktop', 'r', $3)`, [headId, sha, promotedRun]);

    const plan = await planRetention(db());
    const planned = plan.runs.map((r) => r.id);
    expect(planned).toContain(oldRun);
    expect(planned).not.toContain(promotedRun);
    expect(planned).not.toContain(freshRun);
    expect(plan.artifacts.map((a) => a.sha256)).toContain(orphan.sha256);
    const preview = json(await inj({ method: 'POST', url: '/api/retention/preview', payload: {} }));
    expect(preview.projects).toEqual([expect.objectContaining({ project: 'Access Demo', runs: plan.runs.length })]);

    await applyRetention(db(), store, 'test');
    const remaining = (await db().query('SELECT id FROM runs WHERE id = ANY($1)', [[oldRun, promotedRun, freshRun]])).rows.map((r) => r.id);
    expect(remaining.sort()).toEqual([promotedRun, freshRun].sort());
    expect(await store.exists(orphan.sha256)).toBe(false);
    // Revision history still points at its source run after retention.
    const rev = await db().query('SELECT source_run_id FROM reference_revisions WHERE head_id = $1', [headId]);
    expect(rev.rows[0].source_run_id).toBe(promotedRun);
  });
});

describe('backup and restore', () => {
  it('round-trips the database and files into an empty target, and refuses a non-empty one', async () => {
    const backupDir = path.join(dataDir, 'backup-1');
    const m = await backupTo(db(), backupDir, { objectsDir: path.join(dataDir, 'objects'), scriptsDir });
    expect(m.tables.projects.rows).toBeGreaterThan(0);
    expect(m.migrations.length).toBeGreaterThanOrEqual(3);

    t2 = await startTestDatabase();
    const restoreDirs = { objectsDir: path.join(dataDir, 'restored-objects'), scriptsDir: path.join(dataDir, 'restored-scripts') };
    await restoreFrom(t2.db, backupDir, restoreDirs);
    for (const table of ['projects', 'scenarios', 'reference_revisions', 'schedules', 'api_tokens', 'audit_events']) {
      const a = await db().query(`SELECT count(*)::int AS n FROM ${table}`);
      const b = await t2.db.query(`SELECT count(*)::int AS n FROM ${table}`);
      expect(b.rows[0].n, table).toBe(a.rows[0].n);
    }
    expect((await stat(path.join(restoreDirs.scriptsDir, 'home.mjs'))).isFile()).toBe(true);

    // A second restore into the now-populated database must refuse.
    await expect(restoreFrom(t2.db, backupDir, restoreDirs)).rejects.toThrow(/already contains projects/);
  }, 240_000);

  it('detects a tampered table file', async () => {
    const backupDir = path.join(dataDir, 'backup-2');
    await backupTo(db(), backupDir, { objectsDir: path.join(dataDir, 'objects'), scriptsDir });
    await writeFile(path.join(backupDir, 'tables', 'projects.json'), '[]');
    const fresh = await startTestDatabase();
    try {
      await expect(restoreFrom(fresh.db, backupDir, { objectsDir: path.join(dataDir, 'x1'), scriptsDir: path.join(dataDir, 'x2') }))
        .rejects.toThrow(/checksum mismatch/);
    } finally {
      await fresh.stop();
    }
  }, 240_000);

  it('restores a backup from an older server (newer columns get defaults) and refuses one from a newer server', async () => {
    const { createHash } = await import('node:crypto');
    const backupDir = path.join(dataDir, 'backup-old');
    const m = await backupTo(db(), backupDir, { objectsDir: path.join(dataDir, 'objects'), scriptsDir });
    expect(m.tables.schedules.rows).toBeGreaterThan(0);
    // Turn it into a backup from before migrations 005-007: no ui_prompt_cache table, no cron/timezone or expires_at.
    const rewrite = async (table: string, drop: string[]) => {
      const file = path.join(backupDir, 'tables', `${table}.json`);
      const rows = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>[];
      const body = JSON.stringify(rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !drop.includes(k)))));
      await writeFile(file, body);
      m.tables[table].sha256 = createHash('sha256').update(body).digest('hex');
    };
    await rewrite('schedules', ['cron', 'timezone']);
    await rewrite('api_tokens', ['expires_at']);
    delete (m.tables as Record<string, unknown>).ui_prompt_cache;
    const older = m.migrations.filter((n) => n < '005');
    const fresh = await startTestDatabase();
    try {
      const dirs = { objectsDir: path.join(dataDir, 'old-objects'), scriptsDir: path.join(dataDir, 'old-scripts') };
      await writeFile(path.join(backupDir, 'manifest.json'), JSON.stringify({ ...m, migrations: [...m.migrations, '999_future.sql'] }));
      await expect(restoreFrom(fresh.db, backupDir, dirs)).rejects.toThrow(/newer server.*999_future/);

      await writeFile(path.join(backupDir, 'manifest.json'), JSON.stringify({ ...m, migrations: older }));
      await restoreFrom(fresh.db, backupDir, dirs);
      const a = await db().query('SELECT count(*)::int AS n FROM schedules');
      const b = await fresh.db.query("SELECT count(*)::int AS n, bool_and(timezone = 'UTC' AND cron IS NULL) AS defaults FROM schedules");
      expect(b.rows[0]).toEqual({ n: a.rows[0].n, defaults: true });
      expect((await fresh.db.query('SELECT count(*)::int AS n FROM api_tokens WHERE expires_at IS NOT NULL')).rows[0].n).toBe(0);
    } finally {
      await fresh.stop();
    }
  }, 240_000);
});

describe('export and import', () => {
  it('exports settings, scripts, and reference images without secrets, and imports them as a new project', async () => {
    const projectId = (await db().query("SELECT id FROM projects WHERE name = 'Access Demo'")).rows[0].id;
    await db().query(
      `UPDATE projects SET settings = jsonb_set(settings, '{authProfiles}', $2::jsonb) WHERE id = $1`,
      [projectId, JSON.stringify({ demo: { loginUrl: '/login', usernameSelector: '#e', passwordSelector: '#p', username: 'u', passwordCipher: encryptSecret('pw-to-keep-private') } })]);

    await db().query(`UPDATE projects SET settings = jsonb_set(settings, '{env}', $2::jsonb) WHERE id = $1`,
      [projectId, JSON.stringify({ API_KEY: 'env-secret-value', REGION: 'eu' })]);
    const withEnv = json(await inj({ method: 'GET', url: `/api/projects/${projectId}/export?includeEnv=true` }));
    expect(withEnv.project.settings.env).toEqual({ API_KEY: 'env-secret-value', REGION: 'eu' });

    const image = Buffer.from('reference-image-bytes-for-export');
    const put = await store.put(image);
    await db().query(`INSERT INTO artifacts (sha256, size_bytes) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [put.sha256, image.length]);
    const scenario = (await db().query("SELECT id FROM scenarios WHERE project_id = $1 AND script_path = 'home.mjs'", [projectId])).rows[0].id;
    const defId = (await db().query(`INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, 'export-cap') ON CONFLICT (scenario_id, key) DO UPDATE SET key = EXCLUDED.key RETURNING id`, [scenario])).rows[0].id;
    await headAt(db(), defId, 'desktop', 1, put.sha256);

    const exp = await inj({ method: 'GET', url: `/api/projects/${projectId}/export` });
    expect(exp.statusCode).toBe(200);
    expect(exp.headers['content-disposition']).toMatch(/attachment/);
    const bundle = json(exp);
    expect(exp.body).not.toContain('pw-to-keep-private');
    expect(exp.body).not.toContain('env-secret-value');
    expect(bundle.project.settings.env).toEqual({ API_KEY: '', REGION: '' });
    expect(bundle.project.settings.authProfiles).toEqual({});
    expect(bundle.scenarios[0].references[0].sha256).toBe(put.sha256);

    const imported = json(await inj({
      method: 'POST', url: '/api/projects/import', headers: { 'x-reviewer': 'importer' },
      payload: { ...bundle, project: { ...bundle.project, name: 'Access Demo (copy)' }, scenarios: bundle.scenarios.map((s: { scriptPath: string }) => ({ ...s, scriptPath: 'copy/home.mjs' })) },
    }));
    expect(imported).toMatchObject({ scenarios: 1, references: bundle.scenarios[0].references.length });
    expect(bundle.scenarios[0].references.length).toBeGreaterThan(0);
    const rev = await db().query(
      `SELECT rr.reviewer, rr.kind FROM reference_revisions rr JOIN reference_heads h ON h.id = rr.head_id
       JOIN projects p ON p.name = 'Access Demo (copy)' JOIN scenarios s ON s.project_id = p.id
       JOIN capture_definitions d ON d.scenario_id = s.id AND d.id = h.capture_definition_id`);
    // With tokens enabled the actor is the token's name; the X-Reviewer header is ignored.
    expect(rev.rows[0]).toEqual({ reviewer: 'solo-admin', kind: 'promote' });
    expect((await stat(path.join(scriptsDir, 'copy', 'home.mjs'))).isFile()).toBe(true);
  });

  it('refuses a duplicate project name or an existing script and leaves no partial files behind', async () => {
    const bundle = json(await inj({ method: 'GET', url: `/api/projects/${(await db().query("SELECT id FROM projects WHERE name = 'Access Demo'")).rows[0].id}/export` }));
    const dupName = await inj({ method: 'POST', url: '/api/projects/import', payload: bundle });
    expect(dupName.statusCode).toBe(400);

    const fresh = { ...bundle, project: { ...bundle.project, name: 'Fresh copy' }, scenarios: [{ ...bundle.scenarios[0], scriptPath: 'partial/new.mjs' }, { ...bundle.scenarios[0], name: 'second', scriptPath: 'home.mjs' }] };
    const clash = await inj({ method: 'POST', url: '/api/projects/import', payload: fresh });
    expect(clash.statusCode).toBe(400);
    expect(await stat(path.join(scriptsDir, 'partial', 'new.mjs')).then(() => true, () => false)).toBe(false);
    expect((await db().query("SELECT 1 FROM projects WHERE name = 'Fresh copy'")).rowCount).toBe(0);
  });

  it('rejects an image whose bytes do not match its checksum', async () => {
    const bad = {
      format: 'vr-project', version: 1,
      project: { name: 'Bad bytes', settings: {} },
      scenarios: [{
        name: 'x', scriptPath: 'bad/x.mjs', tags: [], viewports: ['desktop'], script: 'export default {};', captures: ['c'],
        references: [{ key: 'c', viewport: 'desktop', browserKey: 'b', imageBase64: Buffer.from('a').toString('base64'), sha256: createHash('sha256').update('zzz').digest('hex') }],
      }],
    };
    const r = await inj({ method: 'POST', url: '/api/projects/import', payload: bad });
    expect(r.statusCode).toBe(400);
    expect(r.body).toMatch(/checksum/);
  });
});

describe('CI runner (scripts/vr-ci.mjs)', () => {
  const runCi = (args: string[], env: Record<string, string>) => new Promise<{ code: number; out: string }>((resolve) => {
    execFile(process.execPath, ['scripts/vr-ci.mjs', ...args], { env: { ...process.env, ...env }, cwd: path.resolve('.') }, (err, stdout, stderr) => {
      resolve({ code: err ? (err as { code?: number }).code ?? 1 : 0, out: stdout + stderr });
    });
  });
  let url = '';

  beforeAll(async () => {
    url = await app.listen({ port: 0, host: '127.0.0.1' });
  });

  it('exits 2 without a token once access control is on', async () => {
    const r = await runCi(['--url', url, '--project', 'Access Demo', '--env', 'staging'], { VR_TOKEN: '' });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/sign in|unauthorized/i);
  }, 60_000);

  it('exits 2 for an unknown project', async () => {
    const r = await runCi(['--url', url, '--project', 'Nope', '--env', 'staging'], { VR_TOKEN: ADMIN });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/no project named/);
  }, 60_000);

  it('exits 2 when the token lacks the editor role needed to start a run', async () => {
    const viewer = await insertToken('ci-viewer-only', 'viewer');
    const r = await runCi(['--url', url, '--project', 'Access Demo', '--env', 'staging'], { VR_TOKEN: viewer });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/needs the editor role/);
  }, 60_000);

  it('prints usage and exits 2 without arguments', async () => {
    const r = await runCi([], { VR_TOKEN: ADMIN });
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/usage/);
  });
});

describe('HTTPS', () => {
  it('serves the API over TLS with a certificate from npm run cert, and marks the cookie Secure', async () => {
    const tlsData = await mkdtemp(path.join(os.tmpdir(), 'vr-tls-'));
    const gen = await new Promise<number>((resolve) => {
      execFile(process.execPath, ['scripts/cert.mjs'], { env: { ...process.env, DATA_DIR: tlsData } }, (err) => resolve(err ? 1 : 0));
    });
    if (gen !== 0) return; // openssl unavailable on this machine; nothing to check
    const [cert, key] = await Promise.all([readFile(path.join(tlsData, 'tls', 'cert.pem')), readFile(path.join(tlsData, 'tls', 'key.pem'))]);
    const secure = await buildApp(
      { db: db(), store, config: { ...cfg, cookieSecure: true }, recorder: new RecorderManager(1) },
      { https: { cert, key } },
    );
    try {
      await secure.listen({ host: '127.0.0.1', port: 0 });
      const port = (secure.server.address() as { port: number }).port;
      const https = await import('node:https');
      const res = await new Promise<{ status: number; hsts: string | undefined; body: string }>((resolve, reject) => {
        https.get({ host: '127.0.0.1', port, path: '/api/health', ca: cert, servername: 'localhost' }, (r) => {
          let body = '';
          r.on('data', (c) => (body += c));
          r.on('end', () => resolve({ status: r.statusCode ?? 0, hsts: r.headers['strict-transport-security'] as string | undefined, body }));
        }).on('error', reject);
      });
      expect(res.status).toBe(200);
      expect(JSON.parse(res.body).ok).toBe(true);
      expect(res.hsts).toMatch(/max-age=/);
      const signOut = await secure.inject({ method: 'DELETE', url: '/api/session', headers: ADMIN ? bearer(ADMIN) : {} });
      expect(String(signOut.headers['set-cookie'])).toMatch(/; Secure/);
    } finally {
      await secure.close();
    }
  }, 60_000);

  it('picks up a renewed certificate without a restart and ignores a broken one', async () => {
    const tlsData = await mkdtemp(path.join(os.tmpdir(), 'vr-tls-'));
    const gen = (force: boolean) => new Promise<number>((resolve) => {
      execFile(process.execPath, ['scripts/cert.mjs', ...(force ? ['--force'] : [])], { env: { ...process.env, DATA_DIR: tlsData } }, (err) => resolve(err ? 1 : 0));
    });
    if (await gen(false) !== 0) return; // openssl unavailable on this machine
    const certFile = path.join(tlsData, 'tls', 'cert.pem');
    const keyFile = path.join(tlsData, 'tls', 'key.pem');
    const [cert, key] = await Promise.all([readFile(certFile), readFile(keyFile)]);
    const secure = await buildApp({ db: db(), store, config: cfg, recorder: new RecorderManager(1) }, { https: { cert, key } });
    const { watchCertificates } = await import('../src/server/security/tlsReload.js');
    const logs: string[] = [];
    const watcher = watchCertificates(secure.server as never, { certFile, keyFile }, { intervalMs: 3_600_000, log: (m) => logs.push(m) });
    const tls = await import('node:tls');
    const served = (port: number) => new Promise<string>((resolve, reject) => {
      const s = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false, servername: 'localhost' }, () => {
        resolve(s.getPeerCertificate().fingerprint256);
        s.end();
      }).on('error', reject);
    });
    try {
      await secure.listen({ host: '127.0.0.1', port: 0 });
      const port = (secure.server.address() as { port: number }).port;
      const first = await served(port);

      expect(await gen(true)).toBe(0);
      expect(await watcher.reload()).toBe(true);
      const second = await served(port);
      expect(second).not.toBe(first);

      // A key that does not parse is refused; the server keeps the certificate it has.
      await writeFile(keyFile, 'not a key');
      expect(await watcher.reload()).toBe(false);
      expect(logs.at(-1)).toMatch(/keeping the current one/);
      expect(await served(port)).toBe(second);
    } finally {
      watcher.stop();
      await secure.close();
    }
  }, 60_000);
});

describe('UI clean-up prompt routes', () => {
  it('reports whether Claude analysis is available and 404s for an unknown capture', async () => {
    const status = await inj({ method: 'GET', url: '/api/ai' });
    expect(status.statusCode).toBe(200);
    expect(typeof json(status).available).toBe('boolean');
    const missing = await inj({ method: 'POST', url: '/api/captures/00000000-0000-4000-8000-000000000000/ui-prompt', payload: { mode: 'template' } });
    expect(missing.statusCode).toBe(404);
    const bad = await inj({ method: 'POST', url: '/api/captures/00000000-0000-4000-8000-000000000000/ui-prompt', payload: { mode: 'nope' } });
    expect(bad.statusCode).toBe(400);
  });

  it('caches Claude results per capture, enforces the daily cap, and keeps viewers to the quick prompt', async () => {
    const sharp = (await import('sharp')).default;
    const png = await sharp({ create: { width: 64, height: 48, channels: 3, background: '#abcdef' } }).png().toBuffer();
    const put = await store.put(png);
    await db().query('INSERT INTO artifacts (sha256, size_bytes) VALUES ($1, $2) ON CONFLICT DO NOTHING', [put.sha256, put.sizeBytes]);
    const seed = await seedRun(db(), { checkpoints: ['a', 'b', 'c'] });
    const ids: string[] = [];
    for (const key of ['a', 'b', 'c']) {
      ids.push(await insertCapture(db(), { runId: seed.runId, itemId: seed.itemId, defId: seed.defs[key], status: 'missing_reference', currentSha: put.sha256 }));
    }
    let calls = 0;
    const aiClient = { beta: { messages: { create: async () => {
      calls++;
      return { model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text: `fix ${calls}` }] };
    } } } } as any;
    // The cap counts the whole server's analyses in the last 24 hours, including earlier tests'.
    const used = (await db().query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'capture.ui_prompt' AND created_at > now() - interval '24 hours'`)).rows[0].n;
    const aiApp = await buildApp({ db: db(), store, config: { ...cfg, aiDailyLimit: used + 2 }, recorder: new RecorderManager(1), aiClient });
    try {
      const call = (id: string, body: unknown, headers: Record<string, string> = ADMIN ? bearer(ADMIN) : {}) =>
        aiApp.inject({ method: 'POST', url: `/api/captures/${id}/ui-prompt`, payload: body, headers });

      const first = json(await call(ids[0], { mode: 'ai' }));
      expect(first).toMatchObject({ mode: 'ai', prompt: 'fix 1' });
      expect(first.cachedAt).toBeUndefined();
      const again = json(await call(ids[0], { mode: 'ai' }));
      expect(again).toMatchObject({ mode: 'ai', prompt: 'fix 1' });
      expect(again.cachedAt).toBeTruthy();
      expect(calls).toBe(1);

      expect(json(await call(ids[1], { mode: 'ai' }))).toMatchObject({ mode: 'ai', prompt: 'fix 2' });
      const capped = json(await call(ids[2], { mode: 'ai' }));
      expect(capped.mode).toBe('template');
      expect(capped.fallbackReason).toMatch(/daily limit/);
      expect(calls).toBe(2);
      // A saved result is still served at the cap.
      expect(json(await call(ids[0], { mode: 'ai' })).prompt).toBe('fix 1');

      const status = json(await aiApp.inject({ method: 'GET', url: '/api/ai', headers: ADMIN ? bearer(ADMIN) : {} }));
      expect(status).toMatchObject({ available: true, dailyLimit: used + 2, usedToday: used + 2, allowed: true });

      if (ADMIN) {
        const viewer = await insertToken('ui-prompt-viewer', 'viewer');
        expect((await call(ids[2], { mode: 'template' }, bearer(viewer))).statusCode).toBe(200);
        expect((await call(ids[2], { mode: 'ai' }, bearer(viewer))).statusCode).toBe(403);
      }
    } finally {
      await aiApp.close();
    }
  });
});

describe('image size backfill', () => {
  it('records width and height for older captures from the PNG header', async () => {
    const { backfillCaptureDimensions } = await import('../src/server/services/dimensions.js');
    const sharp = (await import('sharp')).default;
    const png = await sharp({ create: { width: 33, height: 17, channels: 3, background: '#123456' } }).png().toBuffer();
    const put = await store.put(png);
    await db().query('INSERT INTO artifacts (sha256, size_bytes) VALUES ($1, $2) ON CONFLICT DO NOTHING', [put.sha256, put.sizeBytes]);
    const seed = await seedRun(db(), { checkpoints: ['sized', 'lost'] });
    const sized = await insertCapture(db(), { runId: seed.runId, itemId: seed.itemId, defId: seed.defs.sized, status: 'missing_reference', currentSha: put.sha256 });
    // An image whose file is gone is skipped, not retried forever.
    const lostSha = await artifact(db(), 'lost-image');
    const lost = await insertCapture(db(), { runId: seed.runId, itemId: seed.itemId, defId: seed.defs.lost, status: 'missing_reference', currentSha: lostSha });

    expect(await backfillCaptureDimensions(db(), store)).toBeGreaterThanOrEqual(1);
    const rows = (await db().query<{ id: string; width: number | null; height: number | null }>(
      'SELECT id, width, height FROM captures WHERE id = ANY($1)', [[sized, lost]])).rows;
    expect(rows.find((r) => r.id === sized)).toMatchObject({ width: 33, height: 17 });
    expect(rows.find((r) => r.id === lost)).toMatchObject({ width: null, height: null });
    expect(await backfillCaptureDimensions(db(), store)).toBe(0);
  });
});
