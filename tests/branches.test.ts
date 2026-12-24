// Baselines per Git branch, through the real worker, script process, browser and CI script.
import { execFile, execFileSync } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { config as baseConfig, type Config } from '../src/server/config.js';
import { JobWorker } from '../src/server/jobs/worker.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

let t: TestDatabase;
let site: Server;
let app: FastifyInstance;
let api: string;
let config: Config;
let worker: JobWorker;
let project: string;
/** Colour of the page under test; stands in for the deployed version. */
let color = 'red';
let n = 0;
const sha = (c: string) => c.repeat(40);

const call = async (method: 'GET' | 'PUT' | 'POST', url: string, payload?: object) => {
  const r = await app.inject({ method, url, payload });
  expect(r.statusCode, `${method} ${url}: ${r.body}`).toBeLessThan(300);
  return r.json();
};

beforeAll(async () => {
  t = await startTestDatabase();
  site = createServer((_req, res) => { res.setHeader('content-type', 'text/html'); res.end(`<body style="margin:0;background:${color}">page</body>`); });
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-branch-'));
  config = { ...baseConfig, dataDir, scriptsDir: path.join(dataDir, 'scripts'), staticDir: path.join(dataDir, 'none'), oidc: null, browserKey: 'b', workerConcurrency: 1 };
  await mkdir(config.scriptsDir, { recursive: true });
  const store = new ArtifactStore(dataDir);
  await store.init();
  app = await buildApp({ db: t.db, store, config, recorder: new RecorderManager(1) });
  api = await app.listen({ port: 0, host: '127.0.0.1' });
  worker = new JobWorker({ db: t.db, store, config, log: () => undefined });
  await worker.start();
});
afterAll(async () => {
  await worker?.stop(0);
  await app?.close();
  site?.close();
  await t?.stop();
  if (config) await rm(config.dataDir, { recursive: true, force: true });
});

async function newProject(extra: object = {}) {
  const name = `P${++n}`;
  project = (await call('POST', '/api/projects', {
    name,
    settings: {
      environments: { test: { baseUrl: `http://127.0.0.1:${(site.address() as AddressInfo).port}` } }, viewports: { s: { width: 320, height: 200 } },
      stability: { frames: 2, settleMs: 0, maxAttempts: 2 }, ...extra,
    },
  })).id;
  await writeFile(path.join(config.scriptsDir, `${name}.mjs`),
    `export default { run: async ({ page, capture, baseUrl }) => { await page.goto(baseUrl); await capture('home'); } };`);
  await call('POST', `/api/projects/${project}/scenarios`, { name: 'S', scriptPath: `${name}.mjs`, viewports: ['s'] });
  return name;
}
const wait = async (id: string) => {
  for (let i = 0; i < 600; i++) {
    if ((await call('GET', `/api/runs/${id}`)).status === 'completed') return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('run did not finish');
};
/** Runs the project with the page in the given colour, and returns its one capture. */
async function run(as: string, git?: object): Promise<any> {
  color = as;
  const { id } = await call('POST', `/api/projects/${project}/runs`, { environment: 'test', git });
  await wait(id);
  const { items } = await call('GET', `/api/captures?runId=${id}`);
  expect(items, JSON.stringify((await call('GET', `/api/runs/${id}`)).items)).toHaveLength(1);
  return items[0];
}
const promote = (c: any) => app.inject({ method: 'POST', url: '/api/promotions', payload: { items: [{ captureId: c.id, expectedRevision: c.reference_revision }], comment: '' } });
const approve = async (c: any) => { const r = await promote(c); expect(r.statusCode, r.body).toBe(200); };
const verdict = async (c: any) => (await call('GET', `/api/runs/${c.run_id}/verdict`)).verdict;

describe('baselines per branch', () => {
  beforeEach(async () => { await newProject(); });

  it('lets two branches change the same page without affecting each other or the default branch', async () => {
    await approve(await run('red'));
    const a = await run('blue', { branch: 'a' });
    const b = await run('green', { branch: 'b' });
    expect([a, b].map((c) => [c.status, c.baseline, c.reference_revision])).toEqual([['visual_change', 'default-now', 1], ['visual_change', 'default-now', 1]]);
    const preview = (await call('POST', '/api/promotions/preview', { captureIds: [a.id] })).items[0];
    expect(preview).toMatchObject({ eligible: true, branch: 'a', newRevision: 1, currentReferenceRevision: 1 });
    await approve(a);
    await approve(b);
    const again = await Promise.all([await run('blue', { branch: 'a' }), await run('green', { branch: 'b' }), await run('red'), await run('red', { branch: 'main' })]);
    expect(again.map((c) => [c.status, c.baseline])).toEqual([['passed', 'branch'], ['passed', 'branch'], ['passed', 'default'], ['passed', 'default']]);
    expect((await call('GET', `/api/references?projectId=${project}`)).map((h: any) => h.branch)).toEqual(['']);
    expect((await call('GET', `/api/references?projectId=${project}&allBranches=true`)).map((h: any) => h.branch)).toEqual(['', 'a', 'b']);
  });

  it('compares with the default branch as it was at the merge base', async () => {
    await approve(await run('red', { branch: 'main', commit: sha('1') }));
    await approve(await run('blue', { branch: 'main', commit: sha('2') }));
    // Cut before blue was merged: unchanged for this branch. Cut after it: a change.
    expect(await run('red', { branch: 'old', baseCommits: [sha('1')] })).toMatchObject({ status: 'passed', baseline: 'merge-base', reference_revision: 1 });
    expect(await run('red', { branch: 'new', baseCommits: [sha('2'), sha('1')] })).toMatchObject({ status: 'visual_change', baseline: 'merge-base', reference_revision: 2 });
    expect(await run('blue', { branch: 'lost', baseCommits: [sha('9')] })).toMatchObject({ status: 'passed', baseline: 'default-now', reference_revision: 2 });
    // Approving against the older reference is not stale, because it starts the branch's own references.
    const change = await run('green', { branch: 'old', baseCommits: [sha('1')] });
    const twin = await run('green', { branch: 'old', baseCommits: [sha('1')] });
    await approve(change);
    const late = await promote(twin);
    expect([late.statusCode, late.json().details[0].reason]).toEqual([409, expect.stringContaining('stale review')]);
  });

  it('expects a page on a branch unless it was retired there', async () => {
    const first = await run('red');
    await approve(first);
    const script = path.join(config.scriptsDir, `P${n}.mjs`);
    await writeFile(script, `export default { run: async ({ page, capture, baseUrl }) => { await page.goto(baseUrl); await capture('other'); } };`);
    const branch = await run('red', { branch: 'removes-home' });
    const missing = (await call('GET', `/api/runs/${branch.run_id}/verdict`)).missingReferences;
    expect(missing).toMatchObject([{ key: 'home' }]);
    await call('POST', '/api/references/retirement', { headIds: [missing[0].headId], retired: true, runId: branch.run_id });
    expect(await verdict(branch)).toBe('fail'); // Only the new page is left to review.
    expect(await verdict(await run('red'))).toBe('incomplete'); // The default branch still expects it.
  });
});

describe('after a merge', () => {
  it('asks again by default, and carries identical approvals over when the project allows it', async () => {
    await newProject();
    await approve(await run('red'));
    await approve(await run('blue', { branch: 'a' }));
    expect((await run('blue')).status).toBe('visual_change');

    await newProject({ carryOverApprovals: true });
    await approve(await run('red'));
    await approve(await run('blue', { branch: 'a' }));
    await approve(await run('green', { branch: 'b' }));
    const merged = await run('blue', { branch: 'main', commit: sha('3') });
    expect(merged).toMatchObject({ status: 'passed', baseline: 'carried-over', reference_revision: 2, mismatch_pixels: 0 });
    expect(await verdict(merged)).toBe('pass');
    const [head] = await call('GET', `/api/references?projectId=${project}`);
    expect((await call('GET', `/api/references/${head.id}/revisions`))[0]).toMatchObject({ kind: 'merge', reviewer: 'local-reviewer', comment: 'approved on branch "a"' });
    expect(await run('green')).toMatchObject({ status: 'passed', reference_revision: 3 });
    // Running an old commit again must not bring its look back, and a look nobody approved needs review.
    expect((await run('blue')).status).toBe('visual_change');
    expect((await run('yellow')).status).toBe('visual_change');
    // Another branch never takes an approval from its neighbour.
    expect((await run('blue', { branch: 'c' })).status).toBe('visual_change');
  });
});

describe('vr-ci.mjs in a Git repository', () => {
  it('sends the merge base and its history, and warns when it cannot find them', async () => {
    const name = await newProject();
    const repo = await mkdtemp(path.join(os.tmpdir(), 'vr-git-'));
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    git('init', '-b', 'main');
    git('commit', '--allow-empty', '-m', '1');
    git('commit', '--allow-empty', '-m', '2');
    const history = git('rev-list', 'HEAD').split('\n');
    git('checkout', '-b', 'topic');
    git('commit', '--allow-empty', '-m', 'work');
    const head = git('rev-parse', 'HEAD');
    git('checkout', 'main');
    git('commit', '--allow-empty', '-m', 'merged later');
    git('checkout', 'topic');
    const { GITHUB_ACTIONS: _a, GITLAB_CI: _b, ...env } = process.env;
    const ci = (cwd: string, extra: Record<string, string>, ...args: string[]) => new Promise<string>((resolve) => {
      execFile(process.execPath, [path.resolve('scripts/vr-ci.mjs'), '--url', api, '--project', name, '--env', 'test', ...args], { cwd, env: { ...env, ...extra } }, (_e, out, err) => resolve(out + err));
    });
    const last = async () => (await t.db.query('SELECT branch, baseline_branch, base_commits FROM runs WHERE project_id = $1 ORDER BY created_at DESC LIMIT 1', [project])).rows[0];
    expect(await ci(repo, {}, '--branch', 'topic', '--commit', head)).not.toContain('warning');
    expect(await last()).toEqual({ branch: 'topic', baseline_branch: 'topic', base_commits: history });
    expect(await ci(config.dataDir, {}, '--branch', 'topic', '--commit', head)).toContain('fetch-depth: 0');
    expect(await last()).toMatchObject({ baseline_branch: 'topic', base_commits: null });
    expect(await ci(repo, {}, '--branch', 'main')).not.toContain('warning');
    expect(await last()).toMatchObject({ baseline_branch: '' });

    // A fork's "main" is not our main.
    const event = path.join(config.dataDir, 'fork.json');
    await writeFile(event, JSON.stringify({ pull_request: { head: { sha: head, repo: { full_name: 'someone/shop' } } } }));
    await ci(repo, { GITHUB_ACTIONS: 'true', GITHUB_EVENT_PATH: event, GITHUB_REPOSITORY: 'acme/shop', GITHUB_HEAD_REF: 'main' });
    expect(await last()).toMatchObject({ baseline_branch: 'someone/shop:main', base_commits: history });
    await rm(repo, { recursive: true, force: true });
  });
});
