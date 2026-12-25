// Deleting projects and scenarios, ignored areas, and renaming checkpoints with their references, through the API.
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { config as baseConfig } from '../src/server/config.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { readScript } from '../src/server/scripts/builder.js';
import { generateToken, hashToken, requirementFor } from '../src/server/security/auth.js';
import { promoteCaptures } from '../src/server/services/references.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { artifact, capture } from './helpers/fixtures.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

let t: TestDatabase;
let app: FastifyInstance;
let scriptsDir: string;
beforeAll(async () => {
  t = await startTestDatabase();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-manage-'));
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

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';
const call = (method: Method, url: string, payload?: object, headers: Record<string, string> = {}) => app.inject({ method, url, payload, headers });
const one = async (sql: string, args: unknown[] = []) => (await t.db.query(sql, args)).rows[0];
const exists = (file: string) => stat(path.join(scriptsDir, file)).then(() => true, () => false);
const cap = (key: string) => ({ type: 'capture', key });

let n = 0;
/** A project with one scenario. `steps` makes a builder script, `code` a hand-written one. */
async function setup(o: { steps?: object[]; code?: string; name?: string } = {}) {
  const name = o.name ?? `Manage ${++n}`;
  const project = (await call('POST', '/api/projects', { name, settings: { environments: { dev: { baseUrl: 'http://localhost:1' } } } })).json().id as string;
  const file = `manage-${++n}.mjs`;
  if (o.code) await writeFile(path.join(scriptsDir, file), o.code);
  const scenario = (await call('POST', `/api/projects/${project}/scenarios`, { name: 'Shop', scriptPath: file, createTemplate: !o.code })).json().id as string;
  const spec = (steps: object[]) => ({ name: 'Shop', tags: [], viewports: ['desktop'], steps });
  const save = (steps: object[], renames?: object[]) => call('PUT', `/api/scenarios/${scenario}/steps`, { spec: spec(steps), renames });
  if (o.steps) expect((await save(o.steps)).statusCode).toBe(200);
  /** A finished run that captured these keys; approve makes the captures references. */
  const run = async (keys: string[], approve: boolean, status = 'done') => {
    const runId = (await one(`INSERT INTO runs (project_id, environment, base_url, status, finished_at) VALUES ($1, 'dev', 'http://x', 'completed', now()) RETURNING id`, [project])).id;
    const itemId = (await one(`INSERT INTO run_items (run_id, scenario_id, viewport, browser_key, status) VALUES ($1, $2, 'desktop', 'test-browser', $3) RETURNING id`, [runId, scenario, status])).id;
    const captures: Record<string, string> = {};
    for (const key of keys) {
      const defId = (await one(`INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, $2) ON CONFLICT (scenario_id, key) DO UPDATE SET key = EXCLUDED.key RETURNING id`, [scenario, key])).id;
      captures[key] = await capture(t.db, { runId, itemId, defId, status: 'missing_reference', currentSha: await artifact(t.db, key) });
    }
    if (approve) await promoteCaptures(t.db, { items: Object.values(captures).map((captureId) => ({ captureId, expectedRevision: 0 })), reviewer: 'r', comment: '' });
    return { runId, itemId, captures };
  };
  const refs = async () => (await call('GET', `/api/references?scenarioId=${scenario}`)).json() as { id: string; key: string; current_revision: number; current_sha256: string }[];
  const ref = async (key: string) => (await refs()).find((r) => r.key === key)!;
  const script = () => readFile(path.join(scriptsDir, file), 'utf8');
  return { name, project, scenario, file, save, run, refs, ref, script };
}
const rename = (headId: string, key: string) => call('POST', `/api/references/${headId}/rename`, { key });
const stepsOf = (content: string) => { const r = readScript(content); if (r.mode !== 'visual') throw new Error(r.reason); return r.spec.steps; };

describe('deleting a scenario', () => {
  it('removes its captures and references, keeps shared runs and other scenarios, and asks for the name', async () => {
    const p = await setup({ steps: [cap('home')] });
    const alone = await p.run(['home'], true);
    const shared = await p.run(['home'], false);
    const other = (await call('POST', `/api/projects/${p.project}/scenarios`, { name: 'Other', scriptPath: `other-${++n}.mjs`, createTemplate: true })).json().id;
    await one(`INSERT INTO run_items (run_id, scenario_id, viewport, browser_key, status) VALUES ($1, $2, 'desktop', 'test-browser', 'done') RETURNING id`, [shared.runId, other]);
    const url = `/api/scenarios/${p.scenario}`;
    expect((await call('DELETE', url, { name: 'Shopp' })).statusCode).toBe(400);
    const waiting = (await one(`INSERT INTO run_items (run_id, scenario_id, viewport, browser_key, status, retry) VALUES ($1, $2, 'desktop', 'test-browser', 'queued', 1) RETURNING id`, [shared.runId, p.scenario])).id;
    expect((await call('DELETE', url, { name: 'Shop' })).json().message).toContain('waiting or running');
    await t.db.query(`UPDATE run_items SET status = 'done' WHERE id = $1`, [waiting]);
    expect((await call('DELETE', url, { name: 'Shop' })).json()).toEqual({ ok: true, name: 'Shop', keptScripts: [] });
    expect(await exists(p.file)).toBe(false);
    expect((await call('GET', `/api/projects/${p.project}`)).json().scenarios.map((s: any) => s.name)).toEqual(['Other']);
    expect((await t.db.query('SELECT id FROM runs WHERE project_id = $1', [p.project])).rows).toEqual([{ id: shared.runId }]);
    expect((await one('SELECT count(*)::int AS n FROM captures WHERE run_id = ANY($1)', [[alone.runId, shared.runId]])).n).toBe(0);
    expect(await one(`SELECT details->>'name' AS name FROM audit_events WHERE action = 'scenario.delete' AND target = $1`, [p.scenario])).toEqual({ name: 'Shop' });
    expect((await call('DELETE', url, { name: 'Shop' })).statusCode).toBe(404);
    // History is still protected everywhere else.
    await (await setup({ steps: [cap('home')] })).run(['home'], true);
    await expect(t.db.query('DELETE FROM reference_revisions')).rejects.toThrow(/append-only/);
  });

  it('keeps a hand-written script', async () => {
    const p = await setup({ code: 'export default {};' });
    expect((await call('DELETE', `/api/scenarios/${p.scenario}`, { name: 'Shop' })).json().keptScripts).toEqual([p.file]);
    expect(await exists(p.file)).toBe(true);
  });
});

describe('ignored areas', () => {
  const area = { x: 1, y: 2, width: 3, height: 4 };

  it('belong to the checkpoint and screen size, stay inside the screenshot, and cover at most half of it', async () => {
    const p = await setup({ steps: [cap('home')] });
    const { captures } = await p.run(['home', 'cart'], false);
    await t.db.query('UPDATE captures SET width = 20, height = 10 WHERE id = ANY($1)', [Object.values(captures)]);
    const url = `/api/captures/${captures.home}/ignored-areas`;
    const add = async (a: object) => { const r = await call('POST', url, a); return [r.statusCode, r.json().message]; };
    expect((await call('POST', url, { ...area, reason: 'advert' })).json()).toMatchObject([{ ...area, reason: 'advert', created_by: 'local-reviewer' }]);
    expect((await call('GET', `/api/captures/${captures.cart}/ignored-areas`)).json()).toEqual([]);
    expect(await add({ x: 18, y: 0, width: 3, height: 1 })).toEqual([400, 'the area does not fit in the screenshot, which is 20×10']);
    expect(await add({ x: 0, y: 0, width: 10, height: 10 })).toEqual([400, expect.stringContaining('at most half')]);
    expect((await add({ x: 0, y: 0, width: 0, height: 5 }))[0]).toBe(400);
    expect((await add({ x: 0, y: 0, width: 8, height: 11 - 1 }))[0]).toBe(200);

    // They go along in an export, and come back with an import.
    const bundle = (await call('GET', `/api/projects/${p.project}/export`)).json();
    expect(bundle.scenarios[0].ignoredAreas).toHaveLength(2);
    bundle.project.name += ' copy';
    bundle.scenarios[0].scriptPath = `copy-${++n}.mjs`;
    const copy = (await call('POST', '/api/projects/import', bundle)).json().id;
    expect(await one(`SELECT count(*)::int AS n, max(a.reason) AS reason FROM ignored_areas a JOIN capture_definitions d ON d.id = a.capture_definition_id
      JOIN scenarios s ON s.id = d.scenario_id WHERE s.project_id = $1`, [copy])).toEqual({ n: 2, reason: 'advert' });

    const [first] = (await call('GET', url)).json();
    expect((await call('DELETE', `/api/ignored-areas/${first.id}`)).statusCode).toBe(200);
    expect((await call('DELETE', `/api/ignored-areas/${first.id}`)).statusCode).toBe(404);
    expect((await call('GET', url)).json()).toHaveLength(1);
  });

  it('are for reviewers, and deleting a scenario is for administrators', () => {
    expect(requirementFor('POST', '/api/captures/x/ignored-areas')).toBe('reviewer');
    expect(requirementFor('DELETE', '/api/ignored-areas/x')).toBe('reviewer');
    expect(requirementFor('GET', '/api/captures/x/ignored-areas')).toBe('viewer');
    expect(requirementFor('DELETE', '/api/scenarios/x')).toBe('admin');
    expect(requirementFor('PUT', '/api/scenarios/x/steps')).toBe('editor');
  });
});

describe('deleting a project', () => {
  it('removes its runs, references, history and generated script, and leaves other projects alone', async () => {
    const gone = await setup({ steps: [cap('home')] });
    const other = await setup({ steps: [cap('home')] });
    await gone.run(['home'], true);
    await other.run(['home'], true);
    await call('POST', `/api/projects/${gone.project}/schedules`, { environment: 'dev', intervalMinutes: 60 });
    expect((await call('DELETE', `/api/projects/${gone.project}`, { name: 'something else' })).statusCode).toBe(400);
    expect(await gone.refs()).toHaveLength(1);

    const r = await call('DELETE', `/api/projects/${gone.project}`, { name: gone.name });
    expect(r.json()).toEqual({ ok: true, name: gone.name, keptScripts: [] });
    expect((await call('GET', `/api/projects/${gone.project}`)).statusCode).toBe(404);
    expect(await exists(gone.file)).toBe(false);
    for (const table of ['scenarios', 'runs', 'schedules']) expect((await one(`SELECT count(*)::int AS n FROM ${table} WHERE project_id = $1`, [gone.project])).n).toBe(0);
    expect((await one('SELECT count(*)::int AS n FROM script_revisions WHERE scenario_id = $1', [gone.scenario])).n).toBe(0);
    expect(await one(`SELECT actor, details FROM audit_events WHERE action = 'project.delete' AND target = $1`, [gone.project])).toMatchObject({ details: { name: gone.name } });

    expect(await other.refs()).toMatchObject([{ key: 'home', current_revision: 1 }]);
    expect(await exists(other.file)).toBe(true);
    expect((await call('DELETE', `/api/projects/${gone.project}`, { name: gone.name })).statusCode).toBe(404);
  });

  it('keeps hand-written scripts and scripts another project uses', async () => {
    const code = await setup({ code: `export default { async run({ capture }) { await capture('a'); } };` });
    expect((await call('DELETE', `/api/projects/${code.project}`, { name: code.name })).json().keptScripts).toEqual([code.file]);
    expect(await exists(code.file)).toBe(true);
    const [a, b] = [await setup({ steps: [cap('a')] }), await setup({ steps: [cap('a')] })];
    expect((await call('POST', `/api/projects/${b.project}/scenarios`, { name: 'Shared', scriptPath: a.file })).statusCode).toBe(201);
    expect((await call('DELETE', `/api/projects/${a.project}`, { name: a.name })).json().keptScripts).toEqual([a.file]);
    expect(await exists(a.file)).toBe(true);
  });

  it('waits for a run in progress, but not for queued ones', async () => {
    const p = await setup({ steps: [cap('a')] });
    const { itemId } = await p.run([], false, 'running');
    const refused = await call('DELETE', `/api/projects/${p.project}`, { name: p.name });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().message).toMatch(/in progress/);
    await t.db.query(`UPDATE run_items SET status = 'queued' WHERE id = $1`, [itemId]);
    expect((await call('DELETE', `/api/projects/${p.project}`, { name: p.name })).statusCode).toBe(200);
  });

  it('leaves history append-only for everything else', async () => {
    const p = await setup({ steps: [cap('a')] });
    await p.run(['a'], true);
    for (const sql of ['DELETE FROM reference_revisions', 'DELETE FROM script_revisions', 'DELETE FROM audit_events', `UPDATE reference_revisions SET comment = 'x'`]) {
      await expect(t.db.query(sql)).rejects.toThrow(/append-only/);
    }
    const c = await t.db.connect();
    try {
      for (const sql of ['DELETE FROM audit_events', `UPDATE reference_revisions SET comment = 'x'`]) {
        await c.query('BEGIN');
        await c.query(`SELECT set_config('vr.deleting_project', 'on', true)`);
        await expect(c.query(sql)).rejects.toThrow(/append-only/);
        await c.query('ROLLBACK');
      }
    } finally { c.release(); }
  });
});

describe('renaming a checkpoint in the library', () => {
  it('changes the builder script and keeps the image, the history and the captures', async () => {
    const p = await setup({ steps: [cap('cart'), cap('pay')] });
    const { captures } = await p.run(['cart', 'pay'], true);
    const before = await p.ref('cart');
    const r = await rename(before.id, 'basket');
    expect(r.json()).toEqual({ key: 'basket', revision: 2 });
    expect(await p.ref('basket')).toMatchObject({ id: before.id, current_revision: 1, current_sha256: before.current_sha256 });
    expect(stepsOf(await p.script())).toMatchObject([{ key: 'basket' }, { key: 'pay' }]);
    expect((await call('GET', `/api/captures/${captures.cart}`)).json()).toMatchObject({ key: 'basket' });
    expect((await call('GET', `/api/references/${before.id}/revisions`)).json()).toHaveLength(1);
    expect((await rename(before.id, 'not a key')).statusCode).toBe(400);
    const clash = await rename(before.id, 'pay');
    expect(clash.statusCode).toBe(409);
    expect(clash.json().message).toMatch(/already/);
    expect(stepsOf(await p.script())).toMatchObject([{ key: 'basket' }, { key: 'pay' }]);
  });

  it('changes names in hand-written code, also inside custom code steps', async () => {
    const code = await setup({ code: `export default { async run({ capture }) {\n  await capture('cart', { fullPage: true });\n  await capture("cart-2");\n} };` });
    await code.run(['cart', 'cart-2'], true);
    expect((await rename((await code.ref('cart')).id, 'basket')).statusCode).toBe(200);
    expect(await code.script()).toContain(`await capture('basket', { fullPage: true });\n  await capture("cart-2");`);
    const custom = await setup({ steps: [{ type: 'customJs', code: `await capture('cart');` }] });
    await custom.run(['cart'], true);
    expect((await rename((await custom.ref('cart')).id, 'basket')).statusCode).toBe(200);
    expect(stepsOf(await custom.script())).toMatchObject([{ code: `await capture('basket');` }]);
  });

  it('refuses when the script builds the name, and accepts once the script was changed by hand', async () => {
    const p = await setup({ code: 'export default { async run({ capture }) { for (const x of [1]) await capture(`cart-${x}`); } };' });
    await p.run(['cart-1'], true);
    const head = await p.ref('cart-1');
    const refused = await rename(head.id, 'basket');
    expect(refused.statusCode).toBe(400);
    expect(refused.json().message).toMatch(/plain text/);
    // The script was edited and run first: that run recorded the new name without a reference.
    await writeFile(path.join(scriptsDir, p.file), `export default { async run({ capture }) { await capture('basket'); } };`);
    const later = await p.run(['basket'], false);
    expect((await rename(head.id, 'basket')).json()).toEqual({ key: 'basket', revision: null });
    expect(await p.refs()).toMatchObject([{ id: head.id, key: 'basket', current_revision: 1 }]);
    expect((await call('GET', `/api/captures/${later.captures.basket}`)).json()).toMatchObject({ key: 'basket' });
  });

  it('points to the step group a checkpoint comes from, and waits for a running scenario', async () => {
    const p = await setup({ steps: [] });
    await call('POST', `/api/projects/${p.project}/step-groups`, { name: 'checkout', steps: [cap('cart')] });
    await p.save([{ type: 'useGroup', group: 'checkout' }, cap('own')]);
    await p.run(['cart', 'own'], true);
    expect((await rename((await p.ref('cart')).id, 'basket')).json().message).toMatch(/step group "checkout"/);
    await p.run([], false, 'running');
    const own = await p.ref('own');
    expect((await rename(own.id, 'mine')).json().message).toMatch(/running/);
    expect(stepsOf(await p.script())).toMatchObject([{ type: 'useGroup' }, { key: 'own' }]);
  });
});

describe('renaming checkpoints while saving steps', () => {
  it('moves the references along, also when two checkpoints swap keys', async () => {
    const p = await setup({ steps: [cap('a'), cap('b'), cap('c')] });
    await p.run(['a', 'b', 'c'], true);
    const [a, b, c] = [await p.ref('a'), await p.ref('b'), await p.ref('c')];
    const r = await p.save([cap('b'), cap('a'), cap('d')], [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }, { from: 'c', to: 'd' }]);
    expect(r.statusCode, r.body).toBe(200);
    expect(Object.fromEntries((await p.refs()).map((x) => [x.id, x.key]))).toEqual({ [a.id]: 'b', [b.id]: 'a', [c.id]: 'd' });
  });

  it('saves nothing when the new key has references of its own, and can be saved without moving them', async () => {
    const p = await setup({ steps: [cap('old'), cap('new')] });
    await p.run(['old'], true);
    await p.run(['new'], true);
    const before = await p.script();
    const r = await p.save([cap('new')], [{ from: 'old', to: 'new' }]);
    expect(r.statusCode).toBe(409);
    expect(await p.script()).toBe(before);
    expect((await p.save([cap('new')])).statusCode).toBe(200);
    expect((await p.refs()).map((x) => x.key)).toEqual(['new', 'old']);
  });

  it('refuses renames that do not match the steps', async () => {
    const p = await setup({ steps: [cap('a')] });
    expect((await p.save([cap('a')], [{ from: 'a', to: 'z' }])).json().message).toMatch(/no step captures "z"/);
    expect((await p.save([cap('a'), cap('z')], [{ from: 'a', to: 'z' }])).json().message).toMatch(/still captured/);
  });
});

// Last: the first token turns access control on for the whole server.
describe('who may do it', () => {
  it('needs an admin to delete and an editor to rename, however the address is written', async () => {
    const p = await setup({ steps: [cap('a')] });
    await p.run(['a'], true);
    const head = await p.ref('a');
    const auth: Record<string, Record<string, string>> = {};
    for (const role of ['viewer', 'editor', 'reviewer', 'admin']) {
      const token = generateToken();
      await t.db.query(`INSERT INTO api_tokens (name, role, token_hash, created_by) VALUES ($1, $1, $2, 'test')`, [role, hashToken(token)]);
      auth[role] = { authorization: `Bearer ${token}` };
    }
    for (const url of [`/api/projects/${p.project}`, `/api/project%73/${p.project}`]) {
      for (const role of ['viewer', 'editor', 'reviewer']) expect((await call('DELETE', url, { name: p.name }, auth[role])).statusCode, `${role} ${url}`).toBe(403);
    }
    for (const url of ['/api/projects', '/%61pi/projects', '/ap%69/tokens']) expect((await call('GET', url)).statusCode, url).toBe(401);
    expect((await call('GET', '/api/token%73', undefined, auth.viewer)).statusCode).toBe(403);
    expect((await call('POST', `/api/references/${head.id}/rename`, { key: 'b' }, auth.reviewer)).statusCode).toBe(403);
    expect((await call('POST', `/api/references/${head.id}/rename`, { key: 'b' }, auth.editor)).statusCode).toBe(200);
    expect((await call('DELETE', `/api/projects/${p.project}`, { name: p.name }, auth.admin)).statusCode).toBe(200);
  });
});
