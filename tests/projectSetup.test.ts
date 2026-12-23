import { mkdir, mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { config as baseConfig } from '../src/server/config.js';
import { openUrl, stepUrl } from '../src/server/recorder/urls.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

let t: TestDatabase;
let app: FastifyInstance;
beforeAll(async () => {
  t = await startTestDatabase();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-setup-'));
  const scriptsDir = path.join(dataDir, 'scripts');
  await mkdir(scriptsDir, { recursive: true });
  const store = new ArtifactStore(dataDir);
  await store.init();
  app = await buildApp({
    db: t.db, store, recorder: new RecorderManager(1),
    config: { ...baseConfig, dataDir, scriptsDir, staticDir: path.join(dataDir, 'no-client'), oidc: null },
  });
});
afterAll(async () => { await app?.close(); await t?.stop(); });

const create = (name: string, baseUrl: string) =>
  app.inject({ method: 'POST', url: '/api/projects', payload: { name, settings: { environments: { dev: { baseUrl } } } } });

describe('environment addresses', () => {
  it.each(['localhost:4040', 'example.com', 'ftp://example.com', 'http://', ''])('refuses %j when a project is created, and says how to fix it', async (baseUrl) => {
    const r = await create(`bad ${baseUrl}`, baseUrl);
    expect(r.statusCode).toBe(400);
    expect(r.json().message).toMatch(/environment "dev".*http:\/\//);
  });

  it('drops trailing slashes, so steps that start with / do not open a double slash', async () => {
    const r = await create('slash', 'http://localhost:4040/');
    expect(r.statusCode).toBe(201);
    expect(r.json().settings.environments.dev.baseUrl).toBe('http://localhost:4040');
  });

  it('checks settings updates and imports too', async () => {
    const id = (await create('update', 'http://localhost:4040')).json().id;
    const environments = { dev: { baseUrl: 'localhost:4040' } };
    const put = await app.inject({ method: 'PUT', url: `/api/projects/${id}/settings`, payload: { environments } });
    expect(put.statusCode).toBe(400);
    expect(put.json().message).toMatch(/environment "dev"/);
    const imported = await app.inject({
      method: 'POST', url: '/api/projects/import',
      payload: { format: 'vr-project', version: 1, project: { name: 'imported', settings: { environments } }, scenarios: [] },
    });
    expect(imported.statusCode).toBe(400);
  });

  it('still opens a project that was saved with a bad address before this check existed', async () => {
    const id = (await t.db.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id',
      ['legacy', { environments: { dev: { baseUrl: 'localhost:4040' } } }])).rows[0].id;
    expect((await app.inject({ url: `/api/projects/${id}` })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/projects' })).statusCode).toBe(200);
  });
});

describe('validation messages', () => {
  it('says which field is wrong and why, and keeps the structured issues', async () => {
    const r = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'x', settings: { comparison: { maxMismatchPct: 250 } } } });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toMatchObject({ error: 'validation_failed', issues: [{ path: ['comparison', 'maxMismatchPct'] }] });
    expect(r.json().message).toMatch(/^comparison\.maxMismatchPct: .*100/);
  });
});

describe('recorder addresses match what a run opens', () => {
  it.each([
    ['http://h', '/', 'http://h/', '/'],
    ['http://h', 'products?x=1', 'http://h/products?x=1', '/products?x=1'],
    ['http://h/app', '/', 'http://h/app/', '/'],
    ['http://h/app/', '/a#b', 'http://h/app/a#b', '/a#b'],
    ['http://h/app', 'http://h/app/a', 'http://h/app/a', '/a'],
    ['http://h/app', 'http://h/apple', 'http://h/apple', 'http://h/apple'],
  ])('base %s, target %s', (base, target, opened, recorded) => {
    expect(openUrl(base, target).href).toBe(opened);
    expect(stepUrl(base, openUrl(base, target))).toBe(recorded);
  });
});
