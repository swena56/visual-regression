import sharp from 'sharp';
import { spawn, type ChildProcess } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, startTestDatabase, type TestDatabase } from './helpers/pg.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_PORT = await freePort();
const DEMO_URL = `http://127.0.0.1:${DEMO_PORT}`;
const API_PORT = await freePort();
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
  await writeFile(path.join(scriptsDir, 'demo-shop.mjs'), await readFile(path.join(repo, 'examples', 'scripts', 'demo-shop.mjs'), 'utf8'));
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
    // Filtering by scenario returns only that scenario's heads (the builder's checkpoint preview).
    const scenarioId = refs[0].scenario_id;
    const own = (await api('GET', `/api/references?scenarioId=${scenarioId}`)).body as any[];
    expect(own.length).toBe(refs.filter((h) => h.scenario_id === scenarioId).length);
    expect(own.every((h) => h.scenario_id === scenarioId)).toBe(true);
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
    // Masks painted before capture are recorded with their selector, so reviewers can see what was excluded.
    expect(Array.isArray(caps[0].mask_regions)).toBe(true);
    for (const m of caps[0].mask_regions) expect(m.selector).toBe('.timestamp');
  }, 240_000);

  it('restores a signed-in session from a pasted cURL command, without storing the cookie in the clear', async () => {
    const curl = `curl '${DEMO_URL}/account' \\\n  -H 'accept: text/html' \\\n  -b 'demo_session=ok; other=1'`;
    const bad = await api('PUT', `/api/projects/${projectId}/auth-profiles/session`, { kind: 'cookies', curl: 'curl https://x.test' });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toMatch(/no cookies/);
    const prof = await api('PUT', `/api/projects/${projectId}/auth-profiles/session`, {
      kind: 'cookies', curl, loginUrl: '/account', successSelector: '[data-testid="account-welcome"]',
    });
    expect(prof.status, JSON.stringify(prof.body)).toBe(200);
    expect(prof.body.cookieNames).toEqual(['demo_session', 'other']);
    const project = await api('GET', `/api/projects/${projectId}`);
    expect(JSON.stringify(project.body)).not.toContain('demo_session=ok');
    expect(project.body.settings.authProfiles.session).toMatchObject({ kind: 'cookies', cookieUrl: `${DEMO_URL}/account`, passwordSet: true });

    const created = await api('POST', `/api/projects/${projectId}/scenarios`, {
      name: 'Session sign-in', scriptPath: 'session-login.mjs', viewports: ['desktop'], createTemplate: true,
    });
    const saved = await api('PUT', `/api/scenarios/${created.body.id}/steps`, { spec: {
      name: 'Session sign-in', tags: [], viewports: ['desktop'], steps: [
        { type: 'authenticate', profile: 'session' },
        { type: 'navigate', url: '{{baseUrl}}/account' },
        { type: 'waitForReady', waitFor: ['[data-testid="account-welcome"]'] },
        { type: 'capture', key: 'account-session', fullPage: false, mask: [] },
      ] }, comment: 'session profile' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const runId = await startRun({ scenarioIds: [created.body.id] });
    const run = await waitForRun(runId);
    expect(run.items[0].status, run.items[0].error ?? '').toBe('done');
    const caps = await capturesOf(runId);
    expect(caps.map((c) => c.key)).toEqual(['account-session']);
  }, 240_000);

  it('skips a failing optional step, logs it, and still captures', async () => {
    const created = await api('POST', `/api/projects/${projectId}/scenarios`, {
      name: 'Optional step', scriptPath: 'optional-step.mjs', viewports: ['desktop'], createTemplate: true,
    });
    const saved = await api('PUT', `/api/scenarios/${created.body.id}/steps`, { spec: {
      name: 'Optional step', tags: [], viewports: ['desktop'], steps: [
        { type: 'navigate', url: '{{baseUrl}}/' },
        { type: 'waitForSelector', selector: '#no-such-cookie-banner', timeoutMs: 500, optional: true },
        { type: 'waitForReady', waitFor: ['[data-testid="product-card"]'] },
        { type: 'capture', key: 'after-optional', fullPage: false, mask: [] },
      ] }, comment: 'optional step' });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const runId = await startRun({ scenarioIds: [created.body.id] });
    const run = await waitForRun(runId);
    expect(run.items[0].status, run.items[0].error ?? '').toBe('done');
    expect(JSON.stringify(run.items[0].diagnostics)).toContain('optional step 2 (waitForSelector) skipped');
    expect((await capturesOf(runId)).map((c) => c.key)).toEqual(['after-optional']);
  }, 120_000);

  it('records element-relative mask rectangles for an element capture', async () => {
    const created = await api('POST', `/api/projects/${projectId}/scenarios`, {
      name: 'Element mask', scriptPath: 'element-mask.mjs', viewports: ['desktop'], createTemplate: true,
    });
    const saved = await api('PUT', `/api/scenarios/${created.body.id}/steps`, {
      spec: { name: 'Element mask', tags: [], viewports: ['desktop'], steps: [
        { type: 'authenticate', profile: 'demo' },
        { type: 'waitForReady', waitFor: ['[data-testid="account-welcome"]'] },
        { type: 'mask', selectors: ['[data-testid="account-welcome"]'] },
        { type: 'capture', key: 'welcome', fullPage: false, element: '[data-testid="account-welcome"]', mask: [] },
      ] },
      comment: '',
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const runId = await startRun({ scenarioIds: [created.body.id] });
    const run = await waitForRun(runId, 120_000);
    expect(run.items[0].status, run.items[0].error ?? '').toBe('done');
    const caps = await capturesOf(runId);
    expect(caps).toHaveLength(1);
    // The mask covers the whole element, so in element coordinates it is the full image.
    expect(caps[0].mask_regions).toHaveLength(1);
    const m = caps[0].mask_regions[0];
    expect(m.x).toBe(0);
    expect(m.y).toBe(0);
    // The mask covers the element, so its size matches the element capture's recorded size (stored even without a reference).
    expect(m.width).toBeGreaterThan(0);
    expect(m.height).toBeGreaterThan(0);
    expect(caps[0].width).toBe(m.width);
    expect(caps[0].height).toBe(m.height);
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

/** Creates a builder scenario with these steps, runs it on desktop and waits for the result. */
async function runSteps(name: string, scriptPath: string, steps: unknown[]) {
  const scenario = await api('POST', `/api/projects/${projectId}/scenarios`, { name, scriptPath, viewports: ['desktop'], createTemplate: true });
  expect(scenario.status, JSON.stringify(scenario.body)).toBe(201);
  const saved = await api('PUT', `/api/scenarios/${scenario.body.id}/steps`, { spec: { name, tags: [], viewports: ['desktop'], steps } });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return waitForRun(await startRun({ scenarioIds: [scenario.body.id] }));
}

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
    expect(state.body.steps.map((s: any) => s.type)).toEqual(['navigate', 'waitForReady', 'click', 'waitForReady']);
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

  it('counts selector matches on the live page', async () => {
    const count = (selector: string) => rec('POST', `/api/recorder/sessions/${sessionId}/count`, { selector });
    const h1 = await count('h1');
    expect(h1.body).toMatchObject({ selector: 'h1', count: 1, visible: 1 });
    expect((await count('[data-testid="no-such-thing"]')).body).toMatchObject({ count: 0, visible: 0 });
    expect((await count('input[name="email"]')).body.count).toBe(1);
    expect((await count('[[nope')).body.error).toMatch(/not a valid CSS selector/);
  });

  it('records opening the page, so a recording with only a checkpoint captures that page and not a blank one', async () => {
    const created = await rec('POST', '/api/recorder/sessions', { projectId, environment: 'demo', viewport: 'desktop', startPath: '/login' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const recorded = await rec('POST', `/api/recorder/sessions/${created.body.id}/input`, { type: 'checkpoint', key: 'only-checkpoint' });
    await rec('DELETE', `/api/recorder/sessions/${created.body.id}`);
    expect(recorded.body.steps).toMatchObject([
      { type: 'navigate', url: '/login' }, { type: 'waitForReady' }, { type: 'capture', key: 'only-checkpoint' },
    ]);

    const run = await runSteps('Recorded checkpoint', 'recorded-checkpoint.mjs', recorded.body.steps);
    expect(run.items[0].status, run.items[0].error ?? '').toBe('done');
    const [cap] = await capturesOf(run.id);
    const image = Buffer.from(await (await fetch(`${API}/api/artifacts/${cap.current_sha256}`)).arrayBuffer());
    const { channels } = await sharp(image).stats();
    expect(Math.max(...channels.slice(0, 3).map((c) => c.stdev)), 'the captured image is blank').toBeGreaterThan(1);
  }, 180_000);

  it('fails a capture taken before any page was opened, or on a browser error page', async () => {
    const capture = { type: 'capture', key: 'nothing', fullPage: false, mask: [] };
    const unopened = await runSteps('No page', 'no-page.mjs', [capture]);
    expect(unopened.items[0].status).toBe('script_failure');
    expect(unopened.items[0].error).toMatch(/"nothing".*no page is open.*Navigate to URL/);
    expect(await capturesOf(unopened.id)).toHaveLength(0);

    const unreachable = await runSteps('Dead page', 'dead-page.mjs', [{ type: 'navigate', url: 'http://127.0.0.1:9/', optional: true }, capture]);
    expect(unreachable.items[0].status).toBe('script_failure');
    expect(unreachable.items[0].error).toMatch(/"nothing".*(did not load|no page is open)/);
  }, 180_000);

  it('reports a page the server answered with an error, but still captures it', async () => {
    const run = await runSteps('Mistyped page', 'mistyped-page.mjs', [
      { type: 'navigate', url: '/no-such-page?token=private' }, { type: 'capture', key: 'mistyped', fullPage: true, mask: [] },
    ]);
    expect(run.items[0].status, run.items[0].error ?? '').toBe('done');
    expect(run.items[0].diagnostics.pageHttpErrors).toEqual([`404 ${DEMO_URL}/no-such-page`]);
  }, 180_000);

  it('still captures a page that a script builds itself with setContent', async () => {
    const run = await runSteps('Inline page', 'inline-page.mjs', [
      { type: 'customJs', code: "await page.setContent('<h1>Built by the script</h1>');" },
      { type: 'capture', key: 'inline', fullPage: false, mask: [] },
    ]);
    expect(run.items[0].status, run.items[0].error ?? '').toBe('done');
  }, 180_000);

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

  it('re-checks selectors: reports matches of nothing and of several elements, and stops at a failing step', async () => {
    const created = await api('POST', '/api/recorder/sessions', {
      projectId, environment: 'demo', viewport: 'desktop', startPath: '/',
      steps: [
        { type: 'waitForReady', waitFor: ['[data-testid="product-card"]'] },
        { type: 'hover', selector: '[data-testid="product-card"]' },
        { type: 'mask', selectors: ['.no-such-element'] },
        { type: 'navigate', url: '/login' },
        { type: 'type', selector: '#email', text: 'check@example.com' },
        { type: 'assertVisible', selector: '#gone-after-redesign' },
        { type: 'click', selector: '[data-testid="login-submit"]' },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id;
    const r = await api('POST', `/api/recorder/sessions/${id}/check-selectors`, {});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const by = (index: number) => r.body.results.filter((c: any) => c.index === index);
    expect(by(0)[0]).toMatchObject({ expect: 'some', problem: null });
    expect(by(0)[0].count).toBeGreaterThan(1);
    expect(by(1)[0].problem).toMatch(/matches \d+ elements; the first one is used/);
    expect(by(2)[0]).toMatchObject({ count: 0, problem: 'matches nothing on the page' });
    expect(by(4)[0]).toMatchObject({ count: 1, problem: null });
    expect(by(5)[0]).toMatchObject({ count: 0, problem: 'matches nothing on the page' });
    expect(r.body.stoppedAt.index).toBe(5);
    expect(by(6)).toEqual([]);
    expect(r.body.cursor).toBe(5);
    expect((await api('DELETE', `/api/recorder/sessions/${id}`)).status).toBe(200);
  }, 240_000);

  it('skips disabled steps and lets any selector step be fixed in the debugger', async () => {
    const created = await api('POST', '/api/recorder/sessions', {
      projectId, environment: 'demo', viewport: 'desktop', startPath: '/login',
      steps: [
        { type: 'assertText', selector: 'h1', text: 'Would fail', disabled: true },
        { type: 'assertVisible', selector: '#wrong-id' },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id;
    const next = () => api('POST', `/api/recorder/sessions/${id}/next`, {});
    expect((await next()).body).toMatchObject({ ok: true, index: 0, detail: 'disabled, skipped' });
    const patched = await api('PATCH', `/api/recorder/sessions/${id}/steps/1`, { selector: 'h1' });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.steps[1].selector).toBe('h1');
    expect((await next()).body).toMatchObject({ ok: true, index: 1, done: true });
    expect((await api('DELETE', `/api/recorder/sessions/${id}`)).status).toBe(200);
  }, 240_000);

  it('counts selectors inside linked step groups during the selector check', async () => {
    const group = await api('POST', `/api/projects/${projectId}/step-groups`, {
      name: 'check sign-in form',
      steps: [
        { type: 'navigate', url: '/login' },
        { type: 'type', selector: '#email', text: 'group@example.com' },
        { type: 'assertVisible', selector: '#missing-in-group', optional: true },
      ],
    });
    expect(group.status, JSON.stringify(group.body)).toBe(201);
    const created = await api('POST', '/api/recorder/sessions', {
      projectId, environment: 'demo', viewport: 'desktop', startPath: '/',
      steps: [{ type: 'useGroup', group: 'check sign-in form' }, { type: 'assertText', selector: 'h1', text: 'Sign in' }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id;
    const r = await api('POST', `/api/recorder/sessions/${id}/check-selectors`, {});
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.stoppedAt).toBeNull();
    const inGroup = r.body.results.filter((c: any) => c.group);
    expect(inGroup).toEqual([
      expect.objectContaining({ index: 0, selector: '#email', count: 1, problem: null, group: { name: 'check sign-in form', position: 2 } }),
      expect.objectContaining({ index: 0, selector: '#missing-in-group', problem: 'matches nothing on the page', group: { name: 'check sign-in form', position: 3 } }),
    ]);
    expect(r.body.results.find((c: any) => c.index === 1)).toMatchObject({ selector: 'h1', problem: null });
    expect((await api('DELETE', `/api/recorder/sessions/${id}`)).status).toBe(200);
  }, 240_000);

  it('runs mock and custom-code steps in the debugger', async () => {
    const created = await api('POST', '/api/recorder/sessions', {
      projectId, environment: 'demo', viewport: 'desktop', startPath: '/',
      steps: [
        { type: 'mockResponse', urlIncludes: '/api/debug-mocked', status: 200, contentType: 'application/json', body: '{"ok":"mocked"}' },
        {
          type: 'customJs',
          code: [
            "const body = await page.evaluate(() => fetch('/api/debug-mocked').then((r) => r.text()));",
            "if (!body.includes('mocked')) throw new Error('mock not applied: ' + body);",
            "log('body ' + body);",
            "await capture('custom-shot');",
          ].join('\n'),
        },
        { type: 'customJs', code: "throw new Error('deliberate failure');" },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const id = created.body.id;
    const next = () => api('POST', `/api/recorder/sessions/${id}/next`, {});
    const mocked = await next();
    expect(mocked.body.ok, mocked.body.detail).toBe(true);
    expect(mocked.body.detail).toMatch(/debug-mocked/);
    const custom = await next();
    expect(custom.body.ok, custom.body.detail).toBe(true);
    expect(custom.body.detail).toMatch(/custom-shot/);
    expect(custom.body.detail).toMatch(/mocked/);
    const failing = await next();
    expect(failing.body.ok).toBe(false);
    expect(failing.body.detail).toMatch(/deliberate failure/);
    expect((await api('DELETE', `/api/recorder/sessions/${id}`)).status).toBe(200);
  }, 240_000);
});


describe('end-to-end: linked step groups, new step types, keeping hand-written code', () => {
  let linkedId: string;

  it('runs a scenario that links a group and uses cookie, storage, wait and URL steps', async () => {
    const group = await api('POST', `/api/projects/${projectId}/step-groups`, {
      name: 'open account',
      steps: [
        { type: 'setCookie', name: 'demo_session', value: 'ok' },
        { type: 'navigate', url: '/account' },
        { type: 'waitForReady', waitFor: ['[data-testid="account-welcome"]'] },
        { type: 'assertUrl', includes: '/account' },
      ],
    });
    expect(group.status, JSON.stringify(group.body)).toBe(201);

    const created = await api('POST', `/api/projects/${projectId}/scenarios`, {
      name: 'Linked group', scriptPath: 'linked-group.mjs', viewports: ['desktop'], createTemplate: true,
    });
    linkedId = created.body.id;
    const spec = {
      name: 'Linked group', tags: [], viewports: ['desktop'],
      steps: [
        { type: 'useGroup', group: 'open account' },
        { type: 'setStorage', storage: 'local', key: 'tour', value: 'done' },
        { type: 'wait', ms: 100 },
        { type: 'mask', selectors: ['.timestamp'] },
        { type: 'capture', key: 'linked-account', fullPage: false, mask: [] },
      ],
    };
    const saved = await api('PUT', `/api/scenarios/${linkedId}/steps`, { spec });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const script = await api('GET', `/api/scenarios/${linkedId}/script`);
    expect(script.body.mode).toBe('visual');
    expect(script.body.content).toContain('// step 1.2: navigate');
    expect(script.body.spec.steps[0]).toEqual({ type: 'useGroup', group: 'open account' });

    const runId = await startRun({ scenarioIds: [linkedId] });
    const run = await waitForRun(runId);
    expect(run.items[0].status, run.items[0].error ?? '').toBe('done');
    const caps = await capturesOf(runId);
    expect(caps.map((c) => c.key)).toEqual(['linked-account']);
  }, 240_000);

  it('rewrites linked scenarios when the group is saved again, and refuses to delete a linked group', async () => {
    const before = (await api('GET', `/api/scenarios/${linkedId}/revisions`)).body.length;
    const updated = await api('POST', `/api/projects/${projectId}/step-groups`, {
      name: 'open account',
      steps: [
        { type: 'setCookie', name: 'demo_session', value: 'ok' },
        { type: 'navigate', url: '/account' },
        { type: 'waitForReady', waitFor: ['[data-testid="account-welcome"]'] },
        { type: 'assertUrl', includes: '/account' },
        { type: 'wait', ms: 50 },
      ],
    });
    expect(updated.status).toBe(201);
    expect(updated.body.updated).toEqual(['Linked group']);
    expect(updated.body.failed).toEqual([]);
    const script = await api('GET', `/api/scenarios/${linkedId}/script`);
    expect(script.body.mode).toBe('visual');
    expect(script.body.content).toContain('// step 1.5: wait');
    const revisions = (await api('GET', `/api/scenarios/${linkedId}/revisions`)).body;
    expect(revisions.length).toBe(before + 1);
    expect(revisions[0].comment).toBe('step group "open account" updated');

    const del = await api('DELETE', `/api/projects/${projectId}/step-groups/${encodeURIComponent('open account')}`);
    expect(del.status).toBe(400);
    expect(JSON.stringify(del.body)).toMatch(/linked from Linked group/);
    const nested = await api('POST', `/api/projects/${projectId}/step-groups`, { name: 'nested', steps: [{ type: 'useGroup', group: 'open account' }] });
    expect(nested.status).toBe(400);
  });

  it('keeps a hand-written script in the builder as one custom JavaScript step that still runs', async () => {
    const created = await api('POST', `/api/projects/${projectId}/scenarios`, {
      name: 'Hand written', scriptPath: 'hand-written.mjs', viewports: ['desktop'], createTemplate: true,
    });
    const id = created.body.id;
    const current = (await api('GET', `/api/scenarios/${id}/script`)).body.content as string;
    const sdkImport = current.match(/^import .*$/m)![0];
    const hand = [
      sdkImport,
      'export default defineScenario({',
      "  name: 'Hand written',",
      '  async run(ctx) {',
      "    await ctx.page.goto(`${ctx.baseUrl}/login`, { waitUntil: 'domcontentloaded' });",
      "    await ctx.actions.waitForReady({ waitFor: ['#email'] });",
      "    await ctx.capture('hand-login');",
      '  },',
      '});',
      '',
    ].join('\n');
    expect((await api('PUT', `/api/scenarios/${id}/script`, { content: hand })).body.mode).toBe('code');

    const kept = await api('POST', `/api/scenarios/${id}/steps/from-code`, {});
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(kept.body.spec.steps).toHaveLength(1);
    expect(kept.body.spec.steps[0].type).toBe('customJs');
    const saved = await api('PUT', `/api/scenarios/${id}/steps`, { spec: kept.body.spec });
    expect(saved.body.mode).toBe('visual');

    const runId = await startRun({ scenarioIds: [id] });
    const run = await waitForRun(runId);
    expect(run.items[0].status, run.items[0].error ?? '').toBe('done');
    expect((await capturesOf(runId)).map((c) => c.key)).toEqual(['hand-login']);

    // A builder script is refused: there is nothing to convert.
    expect((await api('POST', `/api/scenarios/${id}/steps/from-code`, {})).status).toBe(400);
  }, 240_000);
});
