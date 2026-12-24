import { mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { config as baseConfig } from '../src/server/config.js';
import { checkPages, parsePageLines } from '../src/shared/pages.js';
import { openUrl, stepUrl } from '../src/shared/urls.js';
import { readScript } from '../src/server/scripts/builder.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

let t: TestDatabase;
let app: FastifyInstance;
let scriptsDir: string;
beforeAll(async () => {
  t = await startTestDatabase();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-setup-'));
  scriptsDir = path.join(dataDir, 'scripts');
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

describe('screen sizes and region', () => {
  it('refuses to remove a screen size that a scenario still uses, and names the scenario', async () => {
    const { id, settings } = (await create('sizes', 'http://localhost:4040')).json();
    await app.inject({ method: 'POST', url: `/api/projects/${id}/scenarios`, payload: { name: 'Cart', scriptPath: 'sizes-cart.mjs', viewports: ['mobile'], createTemplate: true } });
    const put = (viewports: object) => app.inject({ method: 'PUT', url: `/api/projects/${id}/settings`, payload: { ...settings, viewports } });
    const { mobile, desktop } = settings.viewports;
    const refused = await put({ desktop });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().message).toMatch(/"mobile" is still used by "Cart"/);
    expect((await put({ mobile, laptop: { width: 1280, height: 800 } })).json().settings.viewports).toEqual({ mobile, laptop: { width: 1280, height: 800 } });
  });

  it('refuses a time zone or locale that does not exist', async () => {
    const { id, settings } = (await create('region', 'http://localhost:4040')).json();
    const put = (change: object) => app.inject({ method: 'PUT', url: `/api/projects/${id}/settings`, payload: { ...settings, ...change } });
    expect((await put({ timezone: 'Europe/Berlim' })).json().message).toMatch(/not a time zone/);
    expect((await put({ locale: 'english!' })).json().message).toMatch(/not a locale/);
    expect((await put({ timezone: 'Europe/Berlin', locale: 'de-DE' })).statusCode).toBe(200);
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

describe('page list', () => {
  const check = (text: string, bases = ['http://h/app']) => checkPages(parsePageLines(text), bases);

  it('reads paths, names and full addresses', () => {
    expect(check('/\n\n/products, Product list\nabout/our-team\nhttp://h/app/x?y=1\n#/settings')).toEqual([
      { path: '/', name: 'Home', problem: null },
      { path: '/products', name: 'Product list', problem: null },
      { path: '/about/our-team', name: 'About / Our team', problem: null },
      { path: '/x?y=1', name: 'X', problem: null },
      { path: '/#/settings', name: 'settings', problem: null },
    ]);
  });

  it('does not invent a name for an address it cannot use', () => {
    expect(check('http://elsewhere/x')[0].name).toBe('');
  });

  it.each([
    ['http://elsewhere/x', /not part of/], ['http://h/other', /not part of/], ['localhost:3000/x', /full address/],
    ['/a b', /spaces/], [', Only a name', /missing/], ['/x\n/x', /same page as entry 1/], ['/a, Same\n/b, same', /also called/],
  ])('explains what is wrong with %j', (text, message) => {
    expect(check(text).at(-1)!.problem).toMatch(message);
  });
});

describe('adding pages', () => {
  const add = (id: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: `/api/projects/${id}/pages`, payload: { viewports: ['desktop', 'mobile'], environment: 'dev', ...payload } });
  const scenarios = async (id: string) => (await app.inject({ url: `/api/projects/${id}` })).json().scenarios as any[];
  const files = async () => (await readdir(scriptsDir, { recursive: true })).filter((f) => f.endsWith('.mjs')).sort();

  it('creates an editable scenario per page and queues one run of exactly those', async () => {
    const id = (await create('Pages', 'http://localhost:4040')).json().id;
    const r = await add(id, { pages: [{ path: '/' }, { path: '/login', name: 'Sign in' }], hide: ['.time'] });
    expect(r.statusCode, r.body).toBe(201);
    expect(r.json()).toMatchObject({ created: [{ name: 'Home', path: '/' }, { name: 'Sign in', path: '/login' }], skipped: [] });
    const run = (await app.inject({ url: `/api/runs/${r.json().runId}` })).json();
    expect(run.items).toHaveLength(4);
    const signIn = (await scenarios(id)).find((s) => s.name === 'Sign in');
    const script = readScript(await readFile(path.join(scriptsDir, signIn.script_path), 'utf8'));
    expect(script).toMatchObject({ mode: 'visual', spec: { viewports: ['desktop', 'mobile'], steps: [
      { type: 'navigate', url: '/login' }, { type: 'waitForReady' }, { type: 'capture', key: 'sign-in', fullPage: true, mask: ['.time'] },
    ] } });
    expect((await app.inject({ url: `/api/scenarios/${signIn.id}/revisions` })).json()).toHaveLength(1);
  });

  it('skips pages the project already has, and starts no run when nothing is new', async () => {
    const id = (await create('Repeat', 'http://localhost:4040')).json().id;
    await add(id, { pages: [{ path: '/' }] });
    const second = await add(id, { pages: [{ path: '/' }, { path: '/new' }] });
    expect(second.json()).toMatchObject({ created: [{ path: '/new' }], skipped: [{ path: '/', scenario: 'Home' }] });
    const third = await add(id, { pages: [{ path: '/' }, { path: '/new' }] });
    expect(third.statusCode).toBe(200);
    expect(third.json()).toMatchObject({ created: [], runId: null });
    expect((await app.inject({ url: `/api/projects/${id}/pages` })).json()).toHaveLength(2);
  });

  it('adds each page once when the form is submitted twice at the same time', async () => {
    const id = (await create('Twice', 'http://localhost:4040')).json().id;
    await Promise.all([add(id, { pages: [{ path: '/' }] }), add(id, { pages: [{ path: '/' }] })]);
    expect(await scenarios(id)).toHaveLength(1);
  });

  it('gives two projects with the same page separate files, and never overwrites one', async () => {
    const id = (await create('Clash', 'http://localhost:4040')).json().id;
    const folder = path.join(scriptsDir, `clash-${id.slice(0, 8)}`);
    await mkdir(folder);
    await writeFile(path.join(folder, 'home.mjs'), 'keep me');
    await add(id, { pages: [{ path: '/' }] });
    expect(await readFile(path.join(folder, 'home.mjs'), 'utf8')).toBe('keep me');
    expect((await scenarios(id))[0].script_path).toMatch(/home-2\.mjs$/);
  });

  it('creates nothing when any entry or option is wrong', async () => {
    const id = (await create('Strict', 'http://localhost:4040')).json().id;
    const before = await files();
    const bad = await add(id, { pages: [{ path: '/ok' }, { path: 'http://elsewhere/' }] });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: 'invalid_pages', pages: [{ problem: null }, { problem: expect.stringMatching(/not part of/) }] });
    for (const wrong of [{ environment: 'nope' }, { viewports: ['watch'] }, { profile: 'nobody' }]) {
      expect((await add(id, { pages: [{ path: '/ok' }], ...wrong })).statusCode).toBe(400);
    }
    expect(await scenarios(id)).toEqual([]);
    expect(await files()).toEqual(before);
  });

  it('removes the files it wrote when the database refuses the change', async () => {
    const id = (await create('Rollback', 'http://localhost:4040')).json().id;
    const before = await files();
    await t.db.query(`CREATE FUNCTION refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$ LANGUAGE plpgsql;
      CREATE TRIGGER refuse BEFORE INSERT ON runs FOR EACH ROW EXECUTE FUNCTION refuse()`);
    try {
      expect((await add(id, { pages: [{ path: '/' }, { path: '/b' }] })).statusCode).toBe(500);
    } finally {
      await t.db.query('DROP TRIGGER refuse ON runs; DROP FUNCTION refuse()');
    }
    expect(await scenarios(id)).toEqual([]);
    expect(await files()).toEqual(before);
  });
});
