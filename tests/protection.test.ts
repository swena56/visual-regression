// What stands between a mistake and an approved reference: checks before a promotion, conflicts between reviewers, project limits.
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { config as baseConfig } from '../src/server/config.js';
import { generateToken, hashToken, requirementFor } from '../src/server/security/auth.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { appendEvents } from '../src/server/services/events.js';
import { deleteUnused, keepArtifact } from '../src/server/services/diagnostics.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { capture, headAt, seedRun } from './helpers/fixtures.js';
import { solidPng } from './helpers/images.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let t: TestDatabase;
let app: FastifyInstance;
let store: ArtifactStore;
let url: string;
let shade = 0;
const db = () => t.db;

beforeAll(async () => {
  t = await startTestDatabase();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-protect-'));
  store = new ArtifactStore(dataDir);
  await store.init();
  app = await buildApp({ db: t.db, store, recorder: new RecorderManager(1), config: { ...baseConfig, dataDir, scriptsDir: path.join(dataDir, 'scripts'), staticDir: path.join(dataDir, 'none'), oidc: null } });
  url = await app.listen({ port: 0, host: '127.0.0.1' });
});
afterAll(async () => { await app?.close(); await t?.stop(); });

const image = async () => keepArtifact({ db: db(), store }, await solidPng(4, 4, [++shade % 256, shade >> 8, 7]), 'image/png');
const post = async (path: string, payload: unknown, as = 'ann') => {
  const r = await app.inject({ method: 'POST', url: path, payload: payload as object, headers: { 'x-reviewer': as } });
  return { status: r.statusCode, body: r.json() };
};
/** A changed capture of a page whose reference is r1. */
async function changed(over: { environment?: object; reference?: object; itemStatus?: string } = {}) {
  const s = await seedRun(db());
  const [old, next] = [await image(), await image()];
  const headId = await headAt(db(), s.defs.checkout, 'desktop', 1, old);
  await db().query(
    `INSERT INTO reference_revisions (head_id, revision, kind, sha256, previous_revision, reviewer, browser_key, viewport, script_revision, environment) VALUES ($1, 1, 'promote', $2, 0, 'seed', 'test-browser', 'desktop', 's', $3)`,
    [headId, old, over.reference ? JSON.stringify(over.reference) : null]);
  if (over.itemStatus) {
    s.itemId = (await db().query(`INSERT INTO run_items (run_id, scenario_id, viewport, browser_key, status, retry) VALUES ($1, $2, 'desktop', 'test-browser', $3, 1) RETURNING id`, [s.runId, s.scenarioId, over.itemStatus])).rows[0].id;
  }
  const id = await capture(db(), { runId: s.runId, itemId: s.itemId, defId: s.defs.checkout, status: 'visual_change', currentSha: next, headId, referenceRevision: 1, referenceSha: old });
  if (over.environment) await db().query('UPDATE captures SET environment = $2 WHERE id = $1', [id, JSON.stringify(over.environment)]);
  return { ...s, id, headId, old, next };
}
const headOf = async (id: string) => (await db().query('SELECT current_revision AS r, current_sha256 AS sha FROM reference_heads WHERE id = $1', [id])).rows[0];

describe('a promotion', () => {
  it('is refused for a capture whose scenario did not finish', async () => {
    for (const itemStatus of ['script_failure', 'timed_out', 'infra_failure', 'cancelled']) {
      const c = await changed({ itemStatus });
      const r = await post('/api/promotions', { items: [{ captureId: c.id, expectedRevision: 1 }] });
      expect(r, itemStatus).toMatchObject({ status: 409, body: { details: [{ reason: 'its scenario did not finish' }] } });
      expect((await post('/api/promotions/preview', { captureIds: [c.id] })).body.items[0].eligible).toBe(false);
      expect(await headOf(c.headId)).toEqual({ r: 1, sha: c.old });
    }
  });

  it('is refused when the image is missing or damaged, for all of the selection', async () => {
    const [good, bad] = [await changed(), await changed()];
    await writeFile(store.pathFor(bad.next), 'not this image');
    const r = await post('/api/promotions', { items: [good, bad].map((c) => ({ captureId: c.id, expectedRevision: 1 })) });
    expect(r).toMatchObject({ status: 409, body: { details: [{ captureId: bad.id, reason: expect.stringContaining('image cannot be used') }] } });
    expect(await headOf(good.headId)).toEqual({ r: 1, sha: good.old });
  });

  it('needs a yes to replace a reference from another environment', async () => {
    const c = await changed({ reference: { browser: 'Chrome/1', fonts: 'a', width: 4 }, environment: { browser: 'Chrome/2', fonts: 'b', width: 4 } });
    const items = [{ captureId: c.id, expectedRevision: 1 }];
    expect((await post('/api/promotions/preview', { captureIds: [c.id] })).body.items[0]).toMatchObject({ eligible: true, environmentChanges: ['browser: Chrome/1 → Chrome/2', 'the installed fonts differ'] });
    expect(await post('/api/promotions', { items })).toMatchObject({ status: 409, body: { details: [{ reason: expect.stringContaining('another environment') }] } });
    expect((await post('/api/promotions', { items, acceptEnvironmentChange: true })).status).toBe(200);
    expect((await db().query('SELECT environment FROM reference_revisions WHERE head_id = $1 AND revision = 2', [c.headId])).rows[0].environment.browser).toBe('Chrome/2');
  });

  it('does not deadlock when two people promote the same pages in another order', async () => {
    const all = await Promise.all([1, 2, 3, 4].map(() => changed()));
    const items = all.map((c) => ({ captureId: c.id, expectedRevision: 1 }));
    const r = await Promise.all([post('/api/promotions', { items }, 'ann'), post('/api/promotions', { items: [...items].reverse() }, 'bob')]);
    expect(r.map((x) => x.status).sort()).toEqual([200, 409]);
    for (const c of all) expect((await headOf(c.headId)).r).toBe(2);
  });

  it('cannot be done around the history, not even in the database', async () => {
    const c = await changed();
    const set = (rev: number, sha: string) => db().query('UPDATE reference_heads SET current_revision = $2, current_sha256 = $3 WHERE id = $1', [c.headId, rev, sha]);
    await expect(set(1, c.next)).rejects.toThrow(/must go from revision 1 to 2/);
    await expect(set(5, c.next)).rejects.toThrow(/must go from revision 1 to 2/);
    await expect(set(2, c.next)).rejects.toThrow(/no revision 2 with this image/);
  });
});

describe('two reviewers', () => {
  it('do not overwrite each other without noticing', async () => {
    const c = await changed();
    const review = (decision: string, seen: string, as: string) => post('/api/captures/review', { captureIds: [c.id], decision, expected: { [c.id]: seen } }, as);
    expect((await review('rejected', 'pending', 'ann')).body).toEqual({ updated: 1 });
    expect(await review('approved', 'pending', 'bob')).toMatchObject({ status: 409, body: { details: [{ captureId: c.id, reason: 'ann set it to "rejected"' }] } });
    // Agreeing is not a conflict, and seeing the other decision first allows to replace it.
    expect((await review('rejected', 'pending', 'bob')).status).toBe(200);
    expect(await post('/api/promotions', { items: [{ captureId: c.id, expectedRevision: 1, expectedReview: 'pending' }] })).toMatchObject({ status: 409, body: { details: [{ reason: 'bob set it to "rejected" since you looked' }] } });
    expect((await review('approved', 'rejected', 'cem')).status).toBe(200);
    // Clients from before this check keep working.
    expect((await post('/api/captures/review', { captureIds: [c.id], decision: 'rejected' })).status).toBe(200);
  });
});

describe('a rollback', () => {
  it('needs an image that is still there', async () => {
    const c = await changed();
    expect((await post('/api/promotions', { items: [{ captureId: c.id, expectedRevision: 1 }] })).status).toBe(200);
    const back = () => post(`/api/references/${c.headId}/rollback`, { toRevision: 1, expectedRevision: 2, comment: '' });
    await writeFile(store.pathFor(c.old), 'damaged');
    expect(await back()).toMatchObject({ status: 400, body: { message: expect.stringContaining('revision 1 cannot be used') } });
    expect(await headOf(c.headId)).toEqual({ r: 2, sha: c.next });
  });
});

describe('cleaning up images while others are stored', () => {
  it('never takes the file of an image that was stored again meanwhile', async () => {
    const deps = { db: db(), store };
    for (let round = 0; round < 15; round++) {
      const bytes = await solidPng(5, 5, [round, 99, 1]);
      const sha = await keepArtifact(deps, bytes, 'image/png');
      await db().query(`UPDATE artifacts SET created_at = now() - interval '3 days' WHERE sha256 = $1`, [sha]);
      await Promise.all([deleteUnused(deps, [sha]), keepArtifact(deps, bytes, 'image/png')]);
      expect((await db().query('SELECT 1 FROM artifacts WHERE sha256 = $1', [sha])).rowCount).toBe(1);
      await expect(store.read(sha)).resolves.toBeInstanceOf(Buffer);
    }
  });
});

describe('following a run', () => {
  /** Reads the stream until `enough`, then hangs up. */
  const listen = (runId: string, headers: Record<string, string>, enough: (text: string) => boolean) => new Promise<string>((resolve, reject) => {
    const req = http.get(`${url}/api/runs/${runId}/stream`, { headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; if (enough(text)) { req.destroy(); resolve(text); } });
      res.on('end', () => resolve(text));
    });
    req.on('error', reject);
    setTimeout(() => reject(new Error('nothing came')), 15_000).unref();
  });
  const ids = (text: string) => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));

  it('goes on after an interruption where it stopped, and ends with the run', async () => {
    const s = await seedRun(db());
    await db().query(`UPDATE runs SET status = 'running', finished_at = NULL WHERE id = $1`, [s.runId]);
    const line = (text: string) => appendEvents(db(), s.runId, { itemId: s.itemId }, [{ kind: 'step', text }]);
    for (const x of ['one', 'two', 'three']) await line(x);
    const first = await listen(s.runId, {}, (x) => ids(x).length >= 3);
    expect(ids(first)).toEqual([1, 2, 3]);
    for (const x of ['four', 'five']) await line(x);
    const more = listen(s.runId, { 'last-event-id': '3' }, () => false);
    await new Promise((r) => setTimeout(r, 1000));
    await line('six');
    await db().query(`UPDATE runs SET status = 'completed' WHERE id = $1`, [s.runId]);
    const text = await more;
    expect(ids(text)).toEqual([4, 5, 6]);
    expect(text).toContain('event: end');
    expect(text).toContain('"status":"completed"');
  });
});

describe('a token limited to one project', () => {
  it('reaches that project only, on every route there is', async () => {
    const mine = await changed();
    const other = await changed();
    const token = generateToken();
    await db().query(`INSERT INTO api_tokens (name, role, token_hash, created_by, project_ids) VALUES ('limited', 'reviewer', $1, 't', $2)`, [hashToken(token), [mine.projectId]]);
    const as = (method: string, path: string, payload?: unknown) => app.inject({ method: method as 'GET', url: path, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload: payload as object } : {}) });
    try {
      // Lists show its own things only.
      for (const [list, id] of [['/api/projects', 'id'], ['/api/runs', 'project_id'], ['/api/references', 'project_id'], ['/api/captures', 'project_id']] as const) {
        const body = (await as('GET', list)).json();
        const rows: Record<string, string>[] = Array.isArray(body) ? body : body.items ?? body.rows;
        expect(rows.length, list).toBeGreaterThan(0);
        expect(JSON.stringify(body), list).not.toContain(other.projectId);
        expect(rows[0][id] ?? mine.projectId, list).toBe(mine.projectId);
      }
      expect(JSON.stringify((await as('GET', '/api/dashboard')).json())).not.toContain(other.projectId);

      const idFor = (path: string, s: typeof mine): Record<string, string> => ({
        ':id': path.startsWith('/api/projects') ? s.projectId : path.startsWith('/api/runs') ? s.runId : path.startsWith('/api/run-items') ? s.itemId : path.startsWith('/api/scenarios') ? s.scenarioId : path.startsWith('/api/captures') ? s.id : s.runId,
        ':headId': s.headId, ':sha256': s.next,
      });
      const fill = (path: string, s: typeof mine) => path.replace(/:\w+/g, (p) => idFor(path, s)[p] ?? '1');
      // Every route there is, read from the source, asked about the other project. It must refuse, or answer without a trace of it.
      // A route that is added without a rule in security/scope.ts is refused, so it passes too.
      const files = (await readdir(path.join(repo, 'src/server/routes'))).map((f) => readFile(path.join(repo, 'src/server/routes', f), 'utf8'));
      const routes = [...(await Promise.all(files)).join('\n').matchAll(/app\.(get|post|put|patch|delete)(?:<[^(]*>)?\('(\/api\/[^']+)'/g)].map((m) => [m[1].toUpperCase(), m[2]]);
      expect(routes.length).toBeGreaterThan(80);
      const foreign = [other.projectId, other.scenarioId, other.runId, other.itemId, other.id, other.headId, other.next];
      for (const [method, path] of routes) {
        if (requirementFor(method, path) === 'public') continue;
        const r = await as(method, fill(path, other), method === 'GET' || method === 'DELETE' ? undefined : {});
        const what = `${method} ${path} answered ${r.statusCode}: ${r.body.slice(0, 200)}`;
        if (path.includes(':') || method !== 'GET') expect([403, 404], what).toContain(r.statusCode);
        // The server of this test has no certificate, so there is none to hand out.
        else expect(path === '/api/ci/certificate' ? [404] : [200, 403], what).toContain(r.statusCode);
        for (const id of foreign) expect(r.body, what).not.toContain(id);
      }

      // Its own project works as before.
      expect((await as('GET', `/api/projects/${mine.projectId}`)).statusCode).toBe(200);
      expect((await as('GET', `/api/captures/${mine.id}`)).statusCode).toBe(200);
      expect((await as('GET', `/api/artifacts/${mine.next}`)).statusCode).toBe(200);
      // One foreign capture in a list refuses all of it.
      expect((await as('POST', '/api/captures/review', { captureIds: [mine.id, other.id], decision: 'approved' })).statusCode).toBe(404);
      expect((await as('POST', '/api/promotions', { items: [{ captureId: mine.id, expectedRevision: 1 }, { captureId: other.id, expectedRevision: 1 }] })).statusCode).toBe(404);
      expect(await headOf(mine.headId)).toMatchObject({ r: 1 });
      expect((await as('POST', '/api/promotions', { items: [{ captureId: mine.id, expectedRevision: 1 }] })).statusCode).toBe(200);
      expect(await headOf(other.headId)).toMatchObject({ r: 1 });
      expect((await app.inject({ method: 'GET', url: '/api/projects', headers: { authorization: 'Bearer vrt_wrong' } })).statusCode).toBe(401);
    } finally { await db().query('DELETE FROM api_tokens'); }
  });

  it('cannot be made for an administrator or a project that does not exist', async () => {
    const { projectId } = await changed();
    expect((await post('/api/tokens', { name: 'a', role: 'admin', projectIds: [projectId] })).status).toBe(400);
    expect((await post('/api/tokens', { name: 'a', role: 'editor', projectIds: ['00000000-0000-4000-8000-000000000000'] })).status).toBe(400);
    expect((await db().query('SELECT 1 FROM api_tokens')).rowCount).toBe(0);
  });
});
