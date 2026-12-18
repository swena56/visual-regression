import { spawn, type ChildProcess } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_PORT = 4141;
const DEMO_URL = `http://127.0.0.1:${DEMO_PORT}`;
const API_PORT = 4142;
const API = `http://127.0.0.1:${API_PORT}`;

let t: TestDatabase;
let server: ChildProcess | undefined;
let demo: ChildProcess | undefined;
let scriptsDir: string;
let dataDir: string;
let projectId: string;

function startDemo(variant: '1' | '2'): Promise<void> {
  demo?.kill();
  demo = spawn(process.execPath, ['--import', 'tsx', 'demo-site/serve.ts'], {
    cwd: repo,
    env: { ...process.env, DEMO_PORT: String(DEMO_PORT), DEMO_VARIANT: variant },
    stdio: 'ignore',
  });
  return waitFor(async () => (await fetch(`${DEMO_URL}/`)).ok, 15_000, 'demo site did not start');
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, message: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { if (await check()) return; } catch { /* not ready yet */ }
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function api<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: { 'x-reviewer': 'e2e-reviewer', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** The real server as its own process: migrations, worker, and HTTP exactly as in production. */
function startServer(env: Record<string, string>): Promise<void> {
  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: repo,
    env: { ...process.env, ...env, HOST: '127.0.0.1', PORT: String(API_PORT), WORKER_CONCURRENCY: '2' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  return waitFor(async () => (await fetch(`${API}/api/health`)).ok, 60_000, 'API server did not start');
}

async function waitForRun(runId: string, timeoutMs = 240_000): Promise<any> {
  let run: any;
  await waitFor(async () => {
    run = (await api('GET', `/api/runs/${runId}`)).body;
    return run.status === 'completed' || run.status === 'cancelled';
  }, timeoutMs, `run ${runId} did not finish`);
  return run;
}

async function startRun(body: Record<string, unknown> = {}) {
  const r = await api('POST', `/api/projects/${projectId}/runs`, { environment: 'demo', ...body });
  expect(r.status).toBe(201);
  return r.body.id as string;
}

async function capturesOf(runId: string) {
  return (await api('GET', `/api/captures?runId=${runId}&limit=500`)).body.items as any[];
}

beforeAll(async () => {
  t = await startTestDatabase();
  dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-e2e-'));
  scriptsDir = path.join(dataDir, 'scripts');
  await mkdir(scriptsDir, { recursive: true });
  await startServer({
    DATABASE_URL: t.url,
    DATA_DIR: dataDir,
    SCRIPTS_DIR: scriptsDir,
    BROWSER_KEY: 'chromium-e2e',
    SECRET_KEY: 'e2e-test-secret-key-0123456789',
    ...(process.env.CHROMIUM_PATH ? { CHROMIUM_PATH: process.env.CHROMIUM_PATH } : {}),
  });

  // Seed exactly as examples/seed-demo.mjs does, through the public API.
  const sdkRel = path.relative(scriptsDir, path.join(repo, 'sdk', 'index.js')).split(path.sep).join('/');
  const source = await readFile(path.join(repo, 'examples', 'scripts', 'demo-shop.mjs'), 'utf8');
  await writeFile(path.join(scriptsDir, 'demo-shop.mjs'), source.replaceAll('__SDK__', sdkRel.startsWith('.') ? sdkRel : `./${sdkRel}`));
  const project = await api('POST', '/api/projects', {
    name: 'Demo Shop',
    settings: {
      environments: { demo: { baseUrl: DEMO_URL } },
      frozenTime: '2026-01-01T00:00:00.000Z',
      randomSeed: 42,
      scriptTimeoutMs: 90_000,
    },
  });
  projectId = project.body.id;
  const scen = await api('POST', `/api/projects/${projectId}/scenarios`, {
    name: 'Demo shop: browse and sign in', scriptPath: 'demo-shop.mjs', tags: ['smoke'], viewports: ['desktop', 'mobile'],
  });
  expect(scen.status).toBe(201);

  await startDemo('1');
}, 240_000);

afterAll(async () => {
  demo?.kill();
  server?.kill('SIGTERM');
  await t?.stop();
  await rm(dataDir, { recursive: true, force: true });
});

describe('end-to-end: browse → baseline → repeat → change → selective promotion', () => {
  it('creates missing-reference captures for every checkpoint in every viewport', async () => {
    const runId = await startRun();
    const run = await waitForRun(runId);
    const caps = await capturesOf(runId);
    const detail = JSON.stringify({ items: run.items.map((i: any) => [i.scenario_name, i.viewport, i.status, i.error]), caps: caps.map((c) => [c.key, c.viewport, c.status]) });
    expect(run.status, detail).toBe('completed');
    expect(run.items.every((i: any) => i.status === 'done'), detail).toBe(true);
    expect(caps, detail).toHaveLength(8);
    expect(caps.every((c) => c.status === 'missing_reference'), detail).toBe(true);
    expect(new Set(caps.map((c) => c.key))).toEqual(new Set(['product-list', 'first-product-card', 'login-form', 'account-orders']));
  }, 240_000);

  it('promotes the baselines and then repeats the same scenario three times with zero changes', async () => {
    const first = await capturesOf((await api('GET', '/api/runs')).body[0].id);
    const preview = await api('POST', '/api/promotions/preview', { captureIds: first.map((c) => c.id) });
    expect(preview.body.eligibleCount).toBe(8);
    const promote = await api('POST', '/api/promotions', {
      items: preview.body.items.map((i: any) => ({ captureId: i.captureId, expectedRevision: i.expectedRevision })),
      comment: 'initial baselines',
    });
    expect(promote.status).toBe(200);

    for (let n = 0; n < 3; n++) {
      const runId = await startRun();
      await waitForRun(runId);
      const caps = await capturesOf(runId);
      const stats = caps.map((c) => `${c.key}/${c.viewport}:${c.status}:${c.mismatch_pixels}`);
      expect(caps.every((c) => c.status === 'passed'), `repeat ${n + 1}: ${stats.join(', ')}`).toBe(true);
    }
  }, 600_000);

  it('detects the intentional change, produces a diff and regions, and does not change references', async () => {
    await startDemo('2');
    const runId = await startRun();
    await waitForRun(runId);
    const caps = await capturesOf(runId);
    const banner = caps.filter((c) => c.key === 'product-list');
    expect(banner).toHaveLength(2);
    for (const c of banner) {
      expect(c.status).toBe('visual_change');
      expect(c.mismatch_pixels).toBeGreaterThan(0);
      expect(c.diff_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(c.regions.length).toBeGreaterThan(0);
    }
    const unchanged = caps.filter((c) => c.key !== 'product-list');
    expect(unchanged.every((c) => c.status === 'passed')).toBe(true);
    const refs = (await api('GET', '/api/references')).body as any[];
    expect(refs.every((h) => h.current_revision === 1)).toBe(true);
  }, 300_000);

  it('promotes only the selected change; the other viewport stays on its old revision; stale re-promotion is refused', async () => {
    const latest = (await api('GET', '/api/runs')).body[0].id;
    const changed = (await capturesOf(latest)).filter((c) => c.key === 'product-list');
    const desktop = changed.find((c) => c.viewport === 'desktop');
    const mobile = changed.find((c) => c.viewport === 'mobile');

    const ok = await api('POST', '/api/promotions', {
      items: [{ captureId: desktop.id, expectedRevision: desktop.reference_revision }],
      comment: 'accept new banner on desktop only',
    });
    expect(ok.status).toBe(200);

    const refs = (await api('GET', '/api/references')).body as any[];
    const d = refs.find((h) => h.key === 'product-list' && h.viewport === 'desktop');
    const m = refs.find((h) => h.key === 'product-list' && h.viewport === 'mobile');
    expect(d.current_revision).toBe(2);
    expect(m.current_revision).toBe(1);

    // The mobile review was based on r1 and was not promoted; promoting it now with r1 is still valid.
    const stillValid = await api('POST', '/api/promotions', {
      items: [{ captureId: mobile.id, expectedRevision: 1 }], comment: '',
    });
    expect(stillValid.status).toBe(200);

    // Re-submitting the desktop capture (already promoted) must fail with a conflict, not silently succeed.
    const again = await api('POST', '/api/promotions', {
      items: [{ captureId: desktop.id, expectedRevision: 1 }], comment: 'duplicate',
    });
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body.details)).toMatch(/already promoted|stale/);

    const history = (await api('GET', `/api/references/${d.id}/revisions`)).body as any[];
    expect(history.map((r) => r.revision)).toEqual([2, 1]);
    expect(history[0].comment).toBe('accept new banner on desktop only');
    expect(history[0].reviewer).toBe('e2e-reviewer');
  }, 300_000);

  it('cancels a long-running scenario, terminates its browser, and leaves the worker healthy', async () => {
    await writeFile(path.join(scriptsDir, 'hang.mjs'),
      `import { defineScenario } from '${path.relative(scriptsDir, path.join(repo, 'sdk', 'index.js')).split(path.sep).join('/').replace(/^(?!\.)/, './')}';
export default defineScenario({ name: 'Hangs forever', run: async ({ page, baseUrl }) => {
  await page.goto(baseUrl + '/');
  await new Promise(() => {});
} });`);
    const created = await api('POST', `/api/projects/${projectId}/scenarios`, {
      name: 'Hangs forever', scriptPath: 'hang.mjs', viewports: ['desktop'],
    });
    expect(created.status).toBe(201);

    const runId = await startRun({ scenarioIds: [created.body.id] });
    await waitFor(async () => (await api('GET', `/api/runs/${runId}`)).body.items[0]?.status === 'running', 30_000, 'hang item never started');

    const cancel = await api('POST', `/api/runs/${runId}/cancel`, {});
    expect(cancel.status).toBe(200);
    const run = await waitForRun(runId, 60_000);
    expect(run.status).toBe('cancelled');
    expect(run.items[0].status).toBe('cancelled');

    // Worker still processes new work after the forced termination.
    const after = await startRun({ scenarioIds: (await api('GET', `/api/projects/${projectId}`)).body.scenarios
      .filter((s: any) => s.script_path === 'demo-shop.mjs').map((s: any) => s.id) });
    const afterRun = await waitForRun(after);
    expect(afterRun.status).toBe('completed');
  }, 300_000);

  it('records script failures with their reason and never classifies them as visual changes', async () => {
    await writeFile(path.join(scriptsDir, 'broken.mjs'),
      `import { defineScenario } from '${path.relative(scriptsDir, path.join(repo, 'sdk', 'index.js')).split(path.sep).join('/').replace(/^(?!\.)/, './')}';
export default defineScenario({ name: 'Broken', run: async ({ page, baseUrl, actions }) => {
  await page.goto(baseUrl + '/');
  await actions.waitForReady({ waitFor: ['[data-testid="does-not-exist"]'], timeoutMs: 1500 });
} });`);
    const created = await api('POST', `/api/projects/${projectId}/scenarios`, { name: 'Broken', scriptPath: 'broken.mjs', viewports: ['desktop'] });
    const runId = await startRun({ scenarioIds: [created.body.id] });
    const run = await waitForRun(runId, 60_000);
    expect(run.items[0].status).toBe('script_failure');
    expect(run.items[0].error).toMatch(/timeout|readiness|does-not-exist|waiting/i);
    expect(run.captureCounts.visual_change ?? 0).toBe(0);
  }, 120_000);
});

describe('end-to-end: visual builder, sign-in profiles, and script history', () => {
  let visualId: string;

  it('creates a scenario whose steps compile to a script, signs in via a profile, and captures', async () => {
    const prof = await api('PUT', `/api/projects/${projectId}/auth-profiles/demo`, {
      loginUrl: '/login', usernameSelector: '#email', passwordSelector: '#password',
      submitSelector: '[data-testid="login-submit"]', successSelector: '[data-testid="account-welcome"]',
      username: 'demo@example.com', password: 'demo-password',
    });
    expect(prof.status).toBe(200);
    const bad = await api('PUT', `/api/projects/${projectId}/auth-profiles/wrong`, {
      loginUrl: '/login', usernameSelector: '#email', passwordSelector: '#password',
      submitSelector: '[data-testid="login-submit"]', successSelector: '[data-testid="account-welcome"]',
      username: 'demo@example.com', password: 'not-the-password',
    });
    expect(bad.status).toBe(200);

    const created = await api('POST', `/api/projects/${projectId}/scenarios`, {
      name: 'Visual sign-in', scriptPath: 'visual-login.mjs', viewports: ['desktop'], createTemplate: true,
    });
    visualId = created.body.id;
    // A new scenario starts as an empty visual-builder file, so the builder is editable right away.
    const fresh = await api('GET', `/api/scenarios/${visualId}/script`);
    expect(fresh.body.mode).toBe('visual');

    const spec = {
      name: 'Visual sign-in', tags: ['visual'], viewports: ['desktop'],
      steps: [
        { type: 'authenticate', profile: 'demo' },
        { type: 'waitForReady', waitFor: ['[data-testid="account-welcome"]'] },
        { type: 'mask', selectors: ['.timestamp'] },
        { type: 'capture', key: 'account-visual', fullPage: false, mask: [] },
      ],
    };
    const saved = await api('PUT', `/api/scenarios/${visualId}/steps`, { spec, comment: 'first build' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.mode).toBe('visual');

    const script = await api('GET', `/api/scenarios/${visualId}/script`);
    expect(script.body.mode).toBe('visual');
    expect(script.body.content).toContain('actions.login("demo")');
    // The secret never lands in the script file or in the project response.
    expect(script.body.content).not.toContain('demo-password');
    const project = await api('GET', `/api/projects/${projectId}`);
    expect(JSON.stringify(project.body)).not.toContain('demo-password');
    expect(JSON.stringify(project.body)).not.toContain('passwordCipher');
    expect(project.body.settings.authProfiles.demo.passwordSet).toBe(true);

    const runId = await startRun({ scenarioIds: [visualId] });
    const run = await waitForRun(runId);
    expect(run.items[0].status, run.items[0].error ?? '').toBe('done');
    const caps = await capturesOf(runId);
    expect(caps).toHaveLength(1);
    expect(caps[0].key).toBe('account-visual');
    expect(caps[0].status).toBe('missing_reference');
  }, 240_000);

  it('fails a sign-in with the wrong stored password as a script failure, not a visual result', async () => {
    const created = await api('POST', `/api/projects/${projectId}/scenarios`, {
      name: 'Wrong password', scriptPath: 'wrong-login.mjs', viewports: ['desktop'], createTemplate: true,
    });
    await api('PUT', `/api/scenarios/${created.body.id}/steps`, {
      spec: { name: 'Wrong password', tags: [], viewports: ['desktop'], steps: [
        { type: 'authenticate', profile: 'wrong' },
        { type: 'capture', key: 'never', fullPage: false, mask: [] },
      ] },
      comment: '',
    });
    const runId = await startRun({ scenarioIds: [created.body.id] });
    const run = await waitForRun(runId, 120_000);
    expect(run.items[0].status).toBe('script_failure');
    expect(run.captureCounts.visual_change ?? 0).toBe(0);
  }, 180_000);

  it('switches a hand-edited script to custom code and keeps every revision', async () => {
    const script = await api('GET', `/api/scenarios/${visualId}/script`);
    const edited = script.body.content.replace('await actions.waitForReady', 'await page.waitForTimeout(10); await actions.waitForReady');
    const put = await api('PUT', `/api/scenarios/${visualId}/script`, { content: edited, comment: 'hand edit' });
    expect(put.body.mode).toBe('code');
    const after = await api('GET', `/api/scenarios/${visualId}/script`);
    expect(after.body.mode).toBe('code');
    expect(after.body.reason).toBe('edited-after-generation');

    const revs = (await api('GET', `/api/scenarios/${visualId}/revisions`)).body as any[];
    expect(revs.map((r) => r.revision)).toEqual([2, 1]);
    const restored = await api('POST', `/api/scenarios/${visualId}/revisions/1/restore`, {});
    expect(restored.status).toBe(200);
    const back = await api('GET', `/api/scenarios/${visualId}/script`);
    expect(back.body.mode).toBe('visual');
    const all = (await api('GET', `/api/scenarios/${visualId}/revisions`)).body as any[];
    expect(all.map((r) => r.revision)).toEqual([3, 2, 1]);
  }, 60_000);

  it('rejects an invalid visual step with field-level issues', async () => {
    const r = await api('PUT', `/api/scenarios/${visualId}/steps`, {
      spec: { name: 'x', tags: [], viewports: ['desktop'], steps: [{ type: 'capture', key: 'dup' }, { type: 'capture', key: 'dup' }] },
    });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body.issues)).toMatch(/duplicate/);
  });
});

describe('end-to-end: interactive recorder', () => {
  let sessionId: string;
  const rec = (method: string, url: string, body?: unknown) => api(method, url, body);
  // Scan the top-left of the page with the recorder's own inspection until a predicate matches.
  const locate = async (pred: (info: any) => boolean, region = { x0: 4, x1: 480, y0: 4, y1: 240, step: 10 }) => {
    const { x0, x1, y0, y1, step } = region;
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
        const r = await rec('POST', `/api/recorder/sessions/${sessionId}/input`, { type: 'inspect', x, y });
        if (r.body.info && pred(r.body.info)) return { x, y };
      }
    }
    return null;
  };

  it('starts a session, streams frames, and records a unique click on a real link', async () => {
    const created = await rec('POST', '/api/recorder/sessions', { projectId, environment: 'demo', viewport: 'desktop', startPath: '/' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    sessionId = created.body.id;

    const frame = await fetch(`${API}/api/recorder/sessions/${sessionId}/frame`);
    expect(frame.status).toBe(200);
    expect(frame.headers.get('content-type')).toMatch(/image\/jpeg/);

    // Find the Account link in the header by asking the recorder what is under each point.
    // The header is right-aligned; scan it at 1440px, leaving the top bar only.
    const hit = await locate((i) => i.selector === 'a[href="/account"]', { x0: 900, x1: 1440, y0: 10, y1: 40, step: 4 });
    expect(hit, 'could not locate the Account link').not.toBeNull();

    const clicked = await rec('POST', `/api/recorder/sessions/${sessionId}/input`, { type: 'click', ...hit! });
    expect(clicked.status).toBe(200);
    expect(clicked.body.step).toEqual({ type: 'click', selector: 'a[href="/account"]' });
    expect(clicked.body.info.candidates.find((c: any) => c.selector === 'a[href="/account"]').unique).toBe(true);

    const state = await rec('GET', `/api/recorder/sessions/${sessionId}`);
    // Signed out, so the account link leads to the sign-in page; the recorder adds a readiness wait.
    expect(state.body.url).toMatch(/\/login$/);
    expect(state.body.steps.map((s: any) => s.type)).toEqual(['click', 'waitForReady']);
  }, 180_000);

  it('records typing into the focused field and coalesces it', async () => {
    await rec('POST', `/api/recorder/sessions/${sessionId}/input`, { type: 'navigate', url: '/login' });
    const field = await locate((i) => i.tag === 'input' && i.selector === '#email', { x0: 4, x1: 600, y0: 40, y1: 400, step: 8 });
    expect(field, 'could not locate an input').not.toBeNull();
    await rec('POST', `/api/recorder/sessions/${sessionId}/input`, { type: 'click', ...field! });
    await rec('POST', `/api/recorder/sessions/${sessionId}/input`, { type: 'text', text: 'ab' });
    const typed = await rec('POST', `/api/recorder/sessions/${sessionId}/input`, { type: 'text', text: 'c' });
    const typeSteps = typed.body.steps.filter((s: any) => s.type === 'type');
    expect(typeSteps).toHaveLength(1);
    expect(typeSteps[0].text).toBe('abc');
    expect(typeSteps[0].selector).toMatch(/input/);
  }, 180_000);

  it('blocks navigation to other origins', async () => {
    const r = await rec('POST', `/api/recorder/sessions/${sessionId}/input`, { type: 'navigate', url: 'https://example.com/' });
    expect(r.status).toBe(400);
    expect(JSON.stringify(r.body)).toMatch(/limited to/);
  });

  it('tests a single recorded step against the live page and reports failure clearly', async () => {
    const r = await rec('POST', `/api/recorder/sessions/${sessionId}/test`, { step: { type: 'assertText', selector: 'h1', text: 'Sign in' } });
    expect(r.body.ok).toBe(true);
    const bad = await rec('POST', `/api/recorder/sessions/${sessionId}/test`, { step: { type: 'assertText', selector: 'h1', text: 'Nonsense' } });
    expect(bad.body.ok).toBe(false);
    expect(bad.body.detail).toMatch(/Nonsense/);
  });

  it('masks elements from the browser in mask mode and lets a recorded selector be replaced', async () => {
    await rec('POST', `/api/recorder/sessions/${sessionId}/input`, { type: 'mode', mode: 'mask' });
    const target = await locate((i) => i.tag === 'label' || i.tag === 'h1', { x0: 4, x1: 600, y0: 4, y1: 400, step: 8 });
    expect(target, 'could not find a point to mask').not.toBeNull();
    const r = await rec('POST', `/api/recorder/sessions/${sessionId}/input`, { type: 'click', ...target! });
    // Masking records a mask step and does not click.
    expect(r.body.step?.type).toBe('mask');
    await rec('POST', `/api/recorder/sessions/${sessionId}/input`, { type: 'mode', mode: 'act' });
    const state = await rec('GET', `/api/recorder/sessions/${sessionId}`);
    expect(state.body.steps.some((s: any) => s.type === 'mask')).toBe(true);
    const idx = state.body.steps.findIndex((s: any) => s.type === 'type');
    const patched = await rec('PATCH', `/api/recorder/sessions/${sessionId}/steps/${idx}`, { selector: 'input[name="email"]' });
    expect(patched.body.steps[idx].selector).toBe('input[name="email"]');
  }, 120_000);

  it('closes the browser when the session is removed', async () => {
    const del = await rec('DELETE', `/api/recorder/sessions/${sessionId}`);
    expect(del.status).toBe(200);
    const after = await fetch(`${API}/api/recorder/sessions/${sessionId}/frame`);
    expect(after.status).toBe(404);
  });
});

describe('end-to-end: step debugging', () => {
  it('runs loaded steps one at a time, stops at a failing step, and continues after skipping it', async () => {
    const created = await api('POST', '/api/recorder/sessions', {
      projectId, environment: 'demo', viewport: 'desktop', startPath: '/',
      steps: [
        { type: 'navigate', url: '/login' },
        { type: 'waitForReady', waitFor: ['#email'] },
        { type: 'type', selector: '#email', text: 'debugger@example.com' },
        { type: 'assertText', selector: 'h1', text: 'Not on this page' },
        { type: 'assertText', selector: 'h1', text: 'Sign in' },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.cursor).toBe(0);
    const id = created.body.id;
    const next = (body: Record<string, unknown> = {}) => api('POST', `/api/recorder/sessions/${id}/next`, body);

    for (let i = 0; i < 3; i++) {
      const r = await next();
      expect(r.body.ok, r.body.detail).toBe(true);
      expect(r.body.index).toBe(i);
    }
    const failed = await next();
    expect(failed.body.ok).toBe(false);
    expect(failed.body.index).toBe(3);
    expect(failed.body.detail).toMatch(/Not on this page/);
    expect(failed.body.cursor).toBe(3);

    const skipped = await next({ skip: true });
    expect(skipped.body).toMatchObject({ ok: true, index: 3, cursor: 4 });
    const last = await next();
    expect(last.body).toMatchObject({ ok: true, index: 4, done: true });

    expect((await api('DELETE', `/api/recorder/sessions/${id}`)).status).toBe(200);
  }, 240_000);
});

