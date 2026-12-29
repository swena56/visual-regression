// Commit statuses, automatic backups and clean-up, archiving, and response headers, against a real database.
import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { config as baseConfig, type Config } from '../src/server/config.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { reportCommitStatuses } from '../src/server/services/commitStatus.js';
import { backupProblems } from '../src/server/services/backup.js';
import { automaticBackup, backupCopyState, backupDirProblem, maintenanceStatus, maintenanceTasks, runIfDue } from '../src/server/services/maintenance.js';
import { promoteCaptures } from '../src/server/services/references.js';
import { runDueSchedules } from '../src/server/services/schedules.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

process.env.SECRET_KEY ??= 'operations-test-secret-key';
const SHA = 'a'.repeat(40);
let t: TestDatabase;
let app: FastifyInstance;
let url: string;
let config: Config;
let store: ArtifactStore;
let github: Server;
let githubAnswer = 201;
const posted: { url: string; auth?: string; body: any }[] = [];
const logs: string[] = [];
const log = (m: string) => { logs.push(m); };
const report = () => reportCommitStatuses(t.db, config, log);

beforeAll(async () => {
  t = await startTestDatabase();
  github = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      posted.push({ url: req.url!, auth: req.headers.authorization, body: JSON.parse(raw) });
      res.statusCode = githubAnswer;
      res.end(JSON.stringify(githubAnswer === 201 ? {} : { message: 'Bad credentials' }));
    });
  });
  await new Promise<void>((r) => github.listen(0, '127.0.0.1', r));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-ops-'));
  config = {
    ...baseConfig, dataDir, scriptsDir: path.join(dataDir, 'scripts'), staticDir: path.join(dataDir, 'none'), oidc: null, workerEnabled: true,
    githubToken: 'gh-test-token', githubApiUrl: `http://127.0.0.1:${(github.address() as AddressInfo).port}`, publicUrl: 'https://vr.example.test',
    backupDir: path.join(dataDir, 'backups'), backupKeep: 2, backupIntervalHours: 24, retentionIntervalHours: 24,
  };
  await mkdir(config.scriptsDir, { recursive: true });
  await writeFile(path.join(config.scriptsDir, 'a.mjs'), '// script');
  store = new ArtifactStore(dataDir);
  await store.init();
  app = await buildApp({ db: t.db, store, config, recorder: new RecorderManager(1) });
  url = await app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(async () => {
  await app?.close();
  github?.close();
  await t?.stop();
  if (config) await rm(config.dataDir, { recursive: true, force: true });
});

const call = (method: 'GET' | 'PUT' | 'POST', path_: string, payload?: object) => app.inject({ method, url: path_, payload });

async function project(name: string): Promise<{ id: string; scenarioId: string }> {
  const id = (await call('POST', '/api/projects', { name, settings: { environments: { test: { baseUrl: 'http://app.test' } }, viewports: { desktop: { width: 800, height: 600 } } } })).json().id;
  const scenarioId = (await t.db.query(
    `INSERT INTO scenarios (project_id, name, script_path, viewports) VALUES ($1, 'Shop', $2, '{desktop}') RETURNING id`, [id, `${name}.mjs`])).rows[0].id;
  return { id, scenarioId };
}

/** Plays the worker: finishes the run with one capture of the given status and returns that capture. */
async function finish(runId: string, scenarioId: string, status: string, key = 'home'): Promise<string> {
  const sha = (await store.put(Buffer.from(`image ${runId}`))).sha256;
  await t.db.query(`INSERT INTO artifacts (sha256, size_bytes, mime) VALUES ($1, 1, 'image/png') ON CONFLICT DO NOTHING`, [sha]);
  const def = (await t.db.query(
    `INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, $2) ON CONFLICT (scenario_id, key) DO UPDATE SET key = EXCLUDED.key RETURNING id`, [scenarioId, key])).rows[0].id;
  const capture = (await t.db.query(
    `INSERT INTO captures (run_id, run_item_id, capture_definition_id, viewport, browser_key, status, reference_revision, current_sha256, browser_version, regions, comparison, stability)
     SELECT run_id, id, $2, viewport, browser_key, $3, 0, $4, 'Chrome/160.0.1.2', '[]', '{}', '{}' FROM run_items WHERE run_id = $1 RETURNING id`, [runId, def, status, sha])).rows[0].id;
  await t.db.query(`UPDATE run_items SET status = 'done', finished_at = now() WHERE run_id = $1`, [runId]);
  await t.db.query(`UPDATE runs SET status = 'completed', finished_at = now() WHERE id = $1`, [runId]);
  return capture;
}

describe('commit statuses', () => {
  it('go from pending to needs review to approved, and are sent once each', async () => {
    const p = await project('Status');
    const started = await call('POST', `/api/projects/${p.id}/runs`, { environment: 'test', git: { repository: 'acme/shop', commit: SHA, branch: 'feature', buildUrl: 'https://ci.test/1' } });
    expect(started.json()).toMatchObject({ reportsStatus: true });
    const runId = started.json().id;
    posted.length = 0;
    expect(await report()).toBe(1);
    expect(await report()).toBe(0);
    expect(posted[0]).toMatchObject({
      url: `/repos/acme/shop/statuses/${SHA}`, auth: 'Bearer gh-test-token',
      body: { state: 'pending', context: 'visual/Status/test', target_url: `https://vr.example.test/#/runs?id=${runId}` },
    });

    const captureId = await finish(runId, p.scenarioId, 'missing_reference');
    await report();
    expect(posted[1].body).toMatchObject({ state: 'failure', description: '1 of 1 capture(s) need review' });

    await promoteCaptures(t.db, { items: [{ captureId, expectedRevision: 0 }], reviewer: 'r', comment: '' });
    await report();
    await report();
    expect(posted.slice(2).map((x) => x.body.state)).toEqual(['success']);
    // The reference remembers which browser made it.
    expect((await t.db.query('SELECT browser_version FROM reference_revisions WHERE source_capture_id = $1', [captureId])).rows).toEqual([{ browser_version: 'Chrome/160.0.1.2' }]);
    expect((await call('GET', `/api/runs/${runId}`)).json()).toMatchObject({ branch: 'feature', build_url: 'https://ci.test/1', status_reported: 'success', status_error: null });
  });

  it('never report a run without a result as green, and leave unstable captures red', async () => {
    const p = await project('NoResult');
    const start = async () => (await call('POST', `/api/projects/${p.id}/runs`, { environment: 'test', git: { repository: 'acme/shop', commit: SHA } })).json().id as string;
    const cancelled = await start();
    const unstable = await start();
    await call('POST', `/api/runs/${cancelled}/cancel`);
    await finish(unstable, p.scenarioId, 'unstable');
    posted.length = 0;
    await report();
    expect(Object.fromEntries(posted.map((x) => [x.body.target_url.split('id=')[1], x.body.state]))).toEqual({ [cancelled]: 'error', [unstable]: 'failure' });
  });

  it('are retried when GitHub refuses, with the reason shown on the run', async () => {
    const p = await project('Retry');
    const runId = (await call('POST', `/api/projects/${p.id}/runs`, { environment: 'test', git: { repository: 'acme/shop', commit: SHA } })).json().id;
    githubAnswer = 401;
    expect(await report()).toBe(0);
    githubAnswer = 201;
    expect((await call('GET', `/api/runs/${runId}`)).json().status_error).toContain('GitHub answered 401: Bad credentials');
    expect(logs.join()).not.toContain('gh-test-token');
    // Not hammered: nothing is sent until the wait is over.
    expect(await report()).toBe(0);
    await t.db.query('UPDATE runs SET status_next_at = now() WHERE id = $1', [runId]);
    expect(await report()).toBe(1);
    expect((await call('GET', `/api/runs/${runId}`)).json()).toMatchObject({ status_reported: 'pending', status_error: null });
  });

  it('refuse a repository or commit that could change the address they are sent to', async () => {
    const p = await project('Bad');
    for (const git of [{ repository: 'acme/..', commit: SHA }, { repository: 'acme/shop/../x', commit: SHA }, { repository: 'acme/shop', commit: 'main' }, { buildUrl: 'javascript:alert(1)' }]) {
      expect((await call('POST', `/api/projects/${p.id}/runs`, { environment: 'test', git })).statusCode, JSON.stringify(git)).toBe(400);
    }
  });

  it('come from the pull request\'s own commit in GitHub Actions, and --no-wait needs them', async () => {
    const p = await project('Actions');
    const event = path.join(config.dataDir, 'event.json');
    await writeFile(event, JSON.stringify({ pull_request: { head: { sha: 'b'.repeat(40) } } }));
    const ci = (args: string[], env: Record<string, string>) => new Promise<{ code: number; out: string }>((resolve) => {
      const { GITHUB_ACTIONS: _a, GITLAB_CI: _b, ...clean } = process.env;
      execFile(process.execPath, ['scripts/vr-ci.mjs', '--url', url, '--project', 'Actions', '--env', 'test', ...args], { env: { ...clean, ...env } },
        (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
    });
    const ok = await ci(['--no-wait'], {
      GITHUB_ACTIONS: 'true', GITHUB_EVENT_PATH: event, GITHUB_SHA: 'c'.repeat(40), GITHUB_REPOSITORY: 'acme/shop', GITHUB_HEAD_REF: 'topic', GITHUB_RUN_ID: '7',
    });
    expect(ok, ok.out).toMatchObject({ code: 0 });
    const runs = (await t.db.query('SELECT repository, commit_sha, branch, build_url FROM runs WHERE project_id = $1', [p.id])).rows;
    expect(runs).toEqual([{ repository: 'acme/shop', commit_sha: 'b'.repeat(40), branch: 'topic', build_url: 'https://github.com/acme/shop/actions/runs/7' }]);
    expect(await ci(['--no-wait'], {})).toMatchObject({ code: 2, out: expect.stringContaining('--no-wait needs') });
  });
});

describe('automatic tasks', () => {
  it('back up on schedule, keep the newest, and leave other folders alone', async () => {
    const dir = config.backupDir!;
    await mkdir(path.join(dir, 'by-hand'), { recursive: true });
    await mkdir(path.join(dir, 'auto-20200101T000000Z.partial'));
    for (const day of ['01', '02', '03']) await automaticBackup({ db: t.db, config }, new Date(`2026-01-${day}T00:00:00Z`));
    expect((await readdir(dir)).sort()).toEqual(['auto-20260102T000000Z', 'auto-20260103T000000Z', 'by-hand']);
    expect((await readdir(path.join(dir, 'auto-20260103T000000Z'))).sort()).toEqual(['manifest.json', 'objects', 'scripts', 'tables']);
    if (process.platform !== 'win32') expect((await stat(path.join(dir, 'auto-20260103T000000Z'))).mode & 0o077).toBe(0);
  });

  it('run once per interval across servers, record failures, and retry those sooner', async () => {
    const [backup, retention] = maintenanceTasks({ db: t.db, store, config, log });
    expect([backup.task, retention.task]).toEqual(['backup', 'retention']);
    // Two servers at the same moment: one of them does it.
    expect((await Promise.all([runIfDue(t.db, retention, log), runIfDue(t.db, retention, log)])).sort()).toEqual([false, true]);
    const failing = { ...backup, run: async () => { throw new Error('disk full'); } };
    expect(await runIfDue(t.db, failing, log)).toBe(true);
    expect(await runIfDue(t.db, backup, log)).toBe(false);
    expect((await maintenanceStatus({ db: t.db, config })).map((m) => [m.task, m.enabled, m.error])).toEqual([['backup', true, 'disk full'], ['retention', true, null], ['diagnostics', true, null], ['integrity', true, null]]);
    await t.db.query(`UPDATE maintenance SET started_at = now() - interval '2 hours'`);
    expect(await runIfDue(t.db, retention, log)).toBe(false);
    expect(await runIfDue(t.db, backup, log)).toBe(true);
    expect((await call('GET', '/api/maintenance')).json()[0]).toMatchObject({ error: null, result: expect.stringContaining('auto-') });
  });

  it('read a backup back, and keep a damaged one apart from the good ones', async () => {
    const dir = path.join(config.dataDir, 'checked');
    const own = { ...config, backupDir: dir };
    const at = (day: number) => new Date(`2026-02-0${day}T00:00:00Z`);
    const { sha256 } = await store.put(Buffer.from('an image'));
    await t.db.query('INSERT INTO artifacts (sha256, mime, size_bytes) VALUES ($1, $2, 8) ON CONFLICT DO NOTHING', [sha256, 'image/png']);
    expect(await automaticBackup({ db: t.db, config: own }, at(1))).toContain('read back and intact');
    await writeFile(store.pathFor(sha256), 'damaged!');
    for (const day of [2, 3]) await expect(automaticBackup({ db: t.db, config: own }, at(day))).rejects.toThrow(`1 image(s) are damaged: ${sha256.slice(0, 12)}`);
    expect((await readdir(dir)).sort()).toEqual(['auto-20260201T000000Z', 'auto-20260203T000000Z.damaged']);
    await rm(store.pathFor(sha256));
    await expect(automaticBackup({ db: t.db, config: own }, at(4))).rejects.toThrow('1 image(s) are missing');
    await store.put(Buffer.from('an image'));
    await automaticBackup({ db: t.db, config: own }, at(5));
    expect(await backupProblems(path.join(dir, 'auto-20260205T000000Z'))).toEqual([]);
    await writeFile(path.join(dir, 'auto-20260205T000000Z', 'tables', 'projects.json'), '[]');
    expect(await backupProblems(path.join(dir, 'auto-20260205T000000Z'))).toEqual(['table projects is damaged']);
    await t.db.query('DELETE FROM artifacts WHERE sha256 = $1', [sha256]);
  });

  it('copy each backup to a second folder, and do not pile up new ones while that is away', async () => {
    const own = { ...config, backupDir: path.join(config.dataDir, 'first'), backupCopyDir: path.join(config.dataDir, 'second') };
    const at = (hour: number) => new Date(Date.UTC(2026, 2, 1, hour));
    for (const hour of [0, 1, 2]) await expect(automaticBackup({ db: t.db, config: own }, at(hour))).rejects.toThrow('is not there');
    expect(await readdir(own.backupDir)).toEqual(['auto-20260301T000000Z']);
    expect(await backupCopyState(own)).toBe('missing');
    await mkdir(own.backupCopyDir);
    expect(await automaticBackup({ db: t.db, config: own }, at(3))).toContain('copied to');
    expect(await readdir(own.backupCopyDir)).toEqual(['auto-20260301T000000Z']);
    expect(await backupProblems(path.join(own.backupCopyDir, 'auto-20260301T000000Z'))).toEqual([]);
    expect(await backupCopyState(own)).toBe('same_disk');
    expect(await backupCopyState(config)).toBe('none');
    for (const hour of [24, 48]) await automaticBackup({ db: t.db, config: own }, at(hour));
    expect((await readdir(own.backupCopyDir)).sort()).toEqual(['auto-20260302T000000Z', 'auto-20260303T000000Z']);
    expect(await backupDirProblem({ ...own, backupCopyDir: path.join(own.backupDir, 'x') })).toContain('must be apart');
    expect(await backupDirProblem(own)).toBeNull();
  });

  it('refuse a backup folder inside what is backed up', async () => {
    expect(await backupDirProblem({ ...config, backupDir: path.join(config.scriptsDir, 'b') })).toContain('must not be inside');
    expect(await backupDirProblem(config)).toBeNull();
    expect(await backupDirProblem({ ...config, backupDir: undefined })).toBeNull();
  });
});

describe('archiving', () => {
  it('stops a scenario or project from running and hides it, and restoring brings it back', async () => {
    const p = await project('Archive');
    const run = () => call('POST', `/api/projects/${p.id}/runs`, { environment: 'test' });
    const first = (await run()).json().id;
    await finish(first, p.scenarioId, 'missing_reference');
    const listed = async () => (await call('GET', `/api/captures?projectId=${p.id}`)).json().total;
    const pending = async () => (await call('GET', '/api/dashboard')).json().projects.find((x: any) => x.id === p.id)?.pending_review;
    expect([await listed(), await pending()]).toEqual([1, 1]);

    await call('PUT', `/api/scenarios/${p.scenarioId}/archived`, { archived: true });
    expect((await run()).json().message).toBe('no scenarios match this run');
    expect((await call('GET', `/api/projects/${p.id}`)).json()).toMatchObject({ scenarios: [], archivedScenarios: [{ name: 'Shop' }] });
    expect([await listed(), await pending()]).toEqual([0, 0]);
    // The run itself still shows what it captured.
    expect((await call('GET', `/api/captures?runId=${first}`)).json().total).toBe(1);
    await call('PUT', `/api/scenarios/${p.scenarioId}/archived`, { archived: false });
    expect((await run()).statusCode).toBe(201);

    await t.db.query(`INSERT INTO schedules (project_id, environment, interval_minutes, next_run_at, created_by) VALUES ($1, 'test', 60, now(), 't')`, [p.id]);
    await call('PUT', `/api/projects/${p.id}/archived`, { archived: true });
    expect((await run()).json().message).toContain('archived');
    expect(await runDueSchedules(t.db, 'k')).toBe(0);
    const names = async (q = '') => (await call('GET', `/api/projects${q}`)).json().map((x: any) => x.name);
    expect(await names()).not.toContain('Archive');
    expect(await names('?archived=true')).toEqual(['Archive']);
    await call('PUT', `/api/projects/${p.id}/archived`, { archived: false });
    expect(await runDueSchedules(t.db, 'k')).toBe(1);
    expect((await t.db.query(`SELECT action FROM audit_events WHERE target = $1 AND action LIKE 'project.%' ORDER BY id`, [p.id])).rows.map((r) => r.action))
      .toEqual(['project.create', 'project.archive', 'project.restore']);
    expect((await call('PUT', '/api/projects/00000000-0000-4000-8000-000000000000/archived', { archived: true })).statusCode).toBe(404);
  });
});

describe('responses', () => {
  it('carry security headers and a request id, and other websites cannot post', async () => {
    const res = await call('GET', '/api/health');
    expect(res.headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'x-request-id': expect.any(String) });
    expect(res.headers['content-security-policy']).toContain("default-src 'self'");
    const post = (site: string) => app.inject({ method: 'POST', url: '/api/retention/preview', headers: { 'sec-fetch-site': site } });
    expect((await post('cross-site')).statusCode).toBe(403);
    expect((await post('same-origin')).statusCode).toBe(200);
  });

  it('name the request when the server fails, without the cause', async () => {
    const broken = await buildApp({ db: { query: async () => { throw new Error('password leaked'); } } as any, store, config, recorder: new RecorderManager(1) });
    const res = await broken.inject({ method: 'GET', url: '/api/health' });
    await broken.close();
    expect(res.statusCode).toBe(500);
    expect(res.json().message).toContain(res.headers['x-request-id']);
    expect(res.body).not.toContain('leaked');
  });
});

describe('monitoring', () => {
  it('reports the queue, results, maintenance and disk in the Prometheus format', async () => {
    const r = await fetch(`${url}/api/metrics`);
    const text = await r.text();
    expect([r.status, r.headers.get('content-type')]).toEqual([200, expect.stringContaining('text/plain')]);
    for (const line of text.trim().split('\n')) expect(line).toMatch(/^(# (HELP|TYPE) visual_\w+ .+|visual_\w+(\{\w+="[^"]*"(,\w+="[^"]*")*\})? [\d.e+-]+)$/);
    const queued = (await t.db.query(`SELECT count(*)::int AS n FROM run_items WHERE status = 'queued'`)).rows[0].n;
    expect(text).toContain(`visual_queue_items{status="queued"} ${queued}\n`);
    expect(text).toMatch(/visual_disk_free_bytes [1-9]/);
    expect(text).toMatch(/visual_maintenance_last_success_timestamp_seconds\{task="backup"\} \d/);
    expect((await fetch(`${url}/api/live`)).status).toBe(200);
  });
});
