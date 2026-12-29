// Notifications: what is reported, once each, signed, retried, and without giving the address away.
import { createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { config as baseConfig, type Config } from '../src/server/config.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { requirementFor } from '../src/server/security/auth.js';
import { notify } from '../src/server/services/notifications.js';
import { runDueSchedules } from '../src/server/services/schedules.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

const SECRET = 'webhook-test-secret';
let t: TestDatabase;
let app: FastifyInstance;
let config: Config;
let receiver: Server;
let answer = 200;
const got: { path: string; headers: Record<string, any>; raw: string; body: any }[] = [];
const logs: string[] = [];
const round = (over: Partial<Config> = {}) => notify(t.db, { ...config, ...over }, (m) => logs.push(m));

beforeAll(async () => {
  t = await startTestDatabase();
  receiver = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      got.push({ path: req.url!, headers: req.headers, raw, body: JSON.parse(raw) });
      if (answer === 302) res.setHeader('location', '/elsewhere');
      res.statusCode = answer;
      res.end();
    });
  });
  await new Promise<void>((r) => receiver.listen(0, '127.0.0.1', r));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-notify-'));
  config = {
    ...baseConfig, dataDir, scriptsDir: path.join(dataDir, 'scripts'), staticDir: path.join(dataDir, 'none'), oidc: null, publicUrl: 'https://vr.example.test',
    notifyWebhookUrl: `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook/secret-path`, notifyWebhookSecret: SECRET, notifyFormat: 'json', notifyRuns: 'scheduled',
  };
  const store = new ArtifactStore(dataDir);
  await store.init();
  app = await buildApp({ db: t.db, store, config, recorder: new RecorderManager(1) });
});
afterAll(async () => {
  await app?.close();
  receiver?.close();
  await t?.stop();
  if (config) await rm(config.dataDir, { recursive: true, force: true });
});
beforeEach(() => { answer = 200; got.length = 0; logs.length = 0; });

async function project(name: string) {
  const id = (await app.inject({ method: 'POST', url: '/api/projects', payload: { name, settings: { environments: { live: { baseUrl: 'http://app.test' } }, viewports: { desktop: { width: 800, height: 600 } } } } })).json().id as string;
  const scenarioId = (await t.db.query(`INSERT INTO scenarios (project_id, name, script_path, viewports) VALUES ($1, 'Shop', $2, '{desktop}') RETURNING id`, [id, `${name}.mjs`])).rows[0].id as string;
  return { id, scenarioId };
}

/** A finished run with one capture of the given status, or a failed script. */
async function finished(p: { id: string; scenarioId: string }, status: string, requestedBy = 'schedule:1234', ago = '1 minute') {
  const run = (await app.inject({ method: 'POST', url: `/api/projects/${p.id}/runs`, payload: { environment: 'live' } })).json().id as string;
  const failed = status === 'script_failure';
  if (!failed) {
    const def = (await t.db.query(`INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, 'home') ON CONFLICT (scenario_id, key) DO UPDATE SET key = 'home' RETURNING id`, [p.scenarioId])).rows[0].id;
    await t.db.query(
      `INSERT INTO captures (run_id, run_item_id, capture_definition_id, viewport, browser_key, status, reference_revision, regions, comparison, stability)
       SELECT run_id, id, $2, viewport, browser_key, $3, 0, '[]', '{}', '{}' FROM run_items WHERE run_id = $1`, [run, def, status]);
  }
  await t.db.query('UPDATE run_items SET status = $2, finished_at = now() WHERE run_id = $1', [run, failed ? status : 'done']);
  await t.db.query(`UPDATE runs SET status = 'completed', requested_by = $2, finished_at = now() - $3::interval WHERE id = $1`, [run, requestedBy, ago]);
  return run;
}

describe('notifications', () => {
  it('report a scheduled run that needs attention once, with a link and a signature', async () => {
    const p = await project('Nightly');
    const run = await finished(p, 'visual_change');
    await finished(p, 'passed');
    await finished(p, 'visual_change', 'someone');
    await finished(p, 'visual_change', 'schedule:1234', '3 days');
    expect(await round()).toBe(1);
    expect(await round()).toBe(0);
    expect(got).toHaveLength(1);
    const { headers, raw, body } = got[0];
    expect(body).toMatchObject({
      event: 'run.needs_attention', text: 'Nightly / live: 1 capture to review', url: `https://vr.example.test/#/runs?id=${run}`,
      project: 'Nightly', environment: 'live', run: { id: run, outcome: 'needs_review', toReview: 1, notPromoted: 0, failed: 0, missing: 0 },
    });
    expect(headers['x-visual-signature']).toBe(`sha256=${createHmac('sha256', SECRET).update(`${headers['x-visual-timestamp']}.${raw}`).digest('hex')}`);
    expect(headers).toMatchObject({ 'x-visual-event': 'run.needs_attention', 'x-visual-delivery': body.id });
  });

  it('can cover every run, in the format Slack accepts', async () => {
    const p = await project('A <b> & c');
    await finished(p, 'script_failure', 'someone');
    await round({ notifyRuns: 'all', notifyFormat: 'slack', publicUrl: undefined });
    // The run someone started in the test before is reported now as well.
    expect(got.map((g) => g.body)).toContainEqual({ text: 'A &lt;b&gt; &amp; c / live: 1 scenario run failed' });
  });

  it('name the cause that failures share', async () => {
    const p = await project('Causes');
    for (const n of [2, 3]) await t.db.query(`INSERT INTO scenarios (project_id, name, script_path, viewports) VALUES ($1, $2, $3, '{desktop}')`, [p.id, `Shop ${n}`, `causes-${n}.mjs`]);
    const run = await finished(p, 'script_failure');
    await t.db.query(`UPDATE run_items SET error = 'net::ERR_CONNECTION_REFUSED at http://app.test/' WHERE run_id = $1`, [run]);
    await round();
    expect(got.map((g) => g.body)).toMatchObject([{ text: 'Causes / live: 3 scenario runs failed. All of the failures: net::ERR_CONNECTION_REFUSED at http://app.test/', cause: { count: 3 } }]);
  });

  it('are sent once by two servers at the same moment', async () => {
    await finished(await project('Twice'), 'missing_reference');
    await Promise.all([round(), round()]);
    await round();
    expect(got).toHaveLength(1);
  });

  it('report a schedule that cannot start once, and again after it has worked', async () => {
    const p = await project('Broken');
    const schedule = (await t.db.query(`INSERT INTO schedules (project_id, environment, interval_minutes, next_run_at, created_by) VALUES ($1, 'gone', 60, now(), 't') RETURNING id`, [p.id])).rows[0].id;
    const attempt = async (environment: string) => {
      await t.db.query('UPDATE schedules SET environment = $2, next_run_at = now() WHERE id = $1', [schedule, environment]);
      await runDueSchedules(t.db, 'k');
      await round();
    };
    await attempt('gone');
    await attempt('gone');
    expect(got.map((g) => [g.body.event, g.body.text])).toEqual([['schedule.failed', 'Broken / gone: the scheduled run could not start: environment "gone" no longer exists']]);
    await attempt('live');
    expect(got).toHaveLength(1);
    await attempt('gone');
    expect(got).toHaveLength(2);
    await t.db.query('DELETE FROM schedules WHERE id = $1', [schedule]);
  });

  it('report a failed backup', async () => {
    await t.db.query(`INSERT INTO maintenance (task, started_at, finished_at, error) VALUES ('backup', now(), now(), 'disk full')`);
    await round();
    await round();
    expect(got.map((g) => g.body.text)).toEqual(['The automatic backup failed: disk full']);
  });

  it('wait and try again when the receiver refuses or redirects, without showing the address', async () => {
    await finished(await project('Retry'), 'missing_reference');
    const again = () => t.db.query('UPDATE notifications SET next_at = now() WHERE sent_at IS NULL');
    answer = 500;
    expect(await round()).toBe(0);
    expect(await round()).toBe(0);
    expect(got).toHaveLength(1);
    expect((await app.inject('/api/notifications')).json()).toMatchObject({ enabled: true, signed: true, waiting: 1, given_up: 0, error: 'the receiver answered 500' });
    answer = 302;
    await again();
    expect(await round()).toBe(0);
    expect(got.map((g) => g.path)).not.toContain('/elsewhere');
    await again();
    expect(await round({ notifyWebhookUrl: 'http://127.0.0.1:1/secret-path' })).toBe(0);
    expect(logs).toHaveLength(3);
    expect(logs.join() + (await app.inject('/api/notifications')).body).not.toContain('secret-path');
    answer = 200;
    await again();
    expect(await round()).toBe(1);
    expect((await app.inject('/api/notifications')).json()).toMatchObject({ waiting: 0, error: null, last_sent: expect.any(String) });
  });

  it('can be tested by an administrator', async () => {
    const send = async () => (await app.inject({ method: 'POST', url: '/api/notifications/test', payload: {} })).json();
    expect(await send()).toEqual({ sent: true, error: null });
    expect(got[0].body).toMatchObject({ event: 'test', url: 'https://vr.example.test' });
    answer = 404;
    expect(await send()).toEqual({ sent: false, error: 'the receiver answered 404' });
    expect([requirementFor('GET', '/api/notifications'), requirementFor('POST', '/api/notifications/test')]).toEqual(['admin', 'admin']);
  });
});
