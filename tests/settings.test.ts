import { mkdir, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { config as baseConfig } from '../src/server/config.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { hashToken } from '../src/server/security/auth.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

process.env.SECRET_KEY ??= 'settings-test-secret-key';
let t: TestDatabase;
let app: FastifyInstance;
let id: string;
const as = (role: string) => ({ authorization: `Bearer vrt_${role}` });
const call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, role: string, payload?: object) => app.inject({ method, url, headers: as(role), payload });

beforeAll(async () => {
  t = await startTestDatabase();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-settings-'));
  const scriptsDir = path.join(dataDir, 'scripts');
  await mkdir(scriptsDir, { recursive: true });
  const store = new ArtifactStore(dataDir);
  await store.init();
  app = await buildApp({ db: t.db, store, config: { ...baseConfig, dataDir, scriptsDir, staticDir: path.join(dataDir, 'none'), oidc: null }, recorder: new RecorderManager(1) });
  for (const role of ['viewer', 'editor', 'admin']) {
    await t.db.query('INSERT INTO api_tokens (name, role, token_hash, created_by) VALUES ($1, $1, $2, $1)', [role, hashToken(`vrt_${role}`)]);
  }
  id = (await call('POST', '/api/projects', 'editor', { name: 'S', settings: { environments: { a: { baseUrl: 'http://a.test' } }, env: { REGION: 'eu', API_KEY: 'plain-value' } } })).json().id;
});
afterAll(async () => { await app?.close(); await t?.stop(); });

it('keeps every change when people save at the same time', async () => {
  const profile = (n: number) => call('PUT', `/api/projects/${id}/auth-profiles/p${n}`, 'editor',
    { kind: 'form', usernameSelector: '#u', passwordSelector: '#p', username: `u${n}`, password: 'pw' });
  const settings = (await call('GET', `/api/projects/${id}`, 'editor')).json().settings;
  const all = await Promise.all([
    ...[1, 2, 3, 4, 5, 6].map(profile),
    call('PUT', `/api/projects/${id}/settings`, 'editor', { ...settings, timezone: 'Europe/Berlin' }),
    call('PUT', `/api/projects/${id}/secrets/TOKEN_A`, 'editor', { value: 'secret-a' }),
    call('PUT', `/api/projects/${id}/secrets/TOKEN_B`, 'editor', { value: 'secret-b' }),
  ]);
  expect(all.map((r) => r.statusCode)).toEqual(all.map(() => 200));
  const after = (await call('GET', `/api/projects/${id}`, 'editor')).json().settings;
  expect(Object.keys(after.authProfiles).sort()).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  expect(after.secretEnv).toEqual({ TOKEN_A: '', TOKEN_B: '' });
  expect(after.timezone).toBe('Europe/Berlin');
});

it('never returns secret values, and hides variable values from viewers', async () => {
  expect((await call('PUT', `/api/projects/${id}/secrets/API_KEY`, 'editor', { value: 'now-secret' })).statusCode).toBe(200);
  // Turning a plain variable into a secret removes the readable copy.
  const editor = (await call('GET', `/api/projects/${id}`, 'editor')).json().settings;
  expect(editor.env).toEqual({ REGION: 'eu' });
  for (const url of ['/api/projects', `/api/projects/${id}`, `/api/projects/${id}/export`]) {
    const body = (await call('GET', url, 'viewer')).body;
    expect(body).not.toMatch(/now-secret|v1:|"eu"/);
  }
  expect((await call('GET', `/api/projects/${id}/export?includeEnv=true`, 'editor')).statusCode).toBe(403);
  const full = await call('GET', `/api/projects/${id}/export?includeEnv=true`, 'admin');
  expect(full.json().project.settings).toMatchObject({ env: { REGION: 'eu' }, secretEnv: {} });
  expect((await call('PUT', `/api/projects/${id}/secrets/bad-name`, 'editor', { value: 'x' })).statusCode).toBe(400);
  expect((await call('PUT', `/api/projects/${id}/secrets/X`, 'viewer', { value: 'x' })).statusCode).toBe(403);
  expect((await call('DELETE', `/api/projects/${id}/secrets/API_KEY`, 'editor')).statusCode).toBe(200);
  expect((await call('DELETE', `/api/projects/${id}/secrets/API_KEY`, 'editor')).statusCode).toBe(404);
});

it('does not accept ciphertext through the settings form', async () => {
  const settings = (await call('GET', `/api/projects/${id}`, 'editor')).json().settings;
  await call('PUT', `/api/projects/${id}/settings`, 'editor', { ...settings, secretEnv: { EVIL: 'v1:a:b:c' } });
  expect(Object.keys((await call('GET', `/api/projects/${id}`, 'editor')).json().settings.secretEnv)).not.toContain('EVIL');
});

it('records the signed-in user as the author of a script, whatever the request claims', async () => {
  const s = (await call('POST', `/api/projects/${id}/scenarios`, 'editor', { name: 'One', scriptPath: 'one.mjs', createTemplate: true })).json();
  await app.inject({ method: 'PUT', url: `/api/scenarios/${s.id}/script`, headers: { ...as('editor'), 'x-reviewer': 'the-boss' }, payload: { content: 'export default {}' } });
  expect((await call('GET', `/api/scenarios/${s.id}/revisions`, 'viewer')).json()[0].actor).toBe('editor');
});
