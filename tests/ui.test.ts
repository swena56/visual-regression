// Browser tests for the web UI: the real server process serving the built client, driven with Puppeteer.
// They cover the problems that passed every API test and were only found by using the UI (VERIFICATION.md I-1).
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureClientBuilt } from './helpers/live.js';
import { freePort, startTestDatabase, type TestDatabase } from './helpers/pg.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_PORT = await freePort();
const API_PORT = await freePort();
const API = `http://127.0.0.1:${API_PORT}`;

let t: TestDatabase;
let server: ChildProcess | undefined;
let demo: ChildProcess | undefined;
let browser: Browser | undefined;
let page: Page;
let firstRunId: string;

async function waitFor(check: () => Promise<boolean>, timeoutMs: number, message: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { if (await check()) return; } catch { /* not ready yet */ }
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((r) => setTimeout(r, 250));
  }
}

async function api<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: { 'x-reviewer': 'ui-test', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${url}: ${res.status} ${text}`);
  return (text ? JSON.parse(text) : null) as T;
}

const run = (cmd: string, args: string[], env: Record<string, string> = {}) => new Promise<void>((resolve, reject) => {
  execFile(cmd, args, { cwd: repo, env: { ...process.env, ...env }, maxBuffer: 32 * 1024 * 1024 }, (err, _out, stderr) =>
    (err ? reject(new Error(`${args.join(' ')} failed: ${stderr || err.message}`)) : resolve()));
});

/** Which capture the viewer shows: checkpoint title plus viewport (one checkpoint has a capture per viewport). */
const identity = () => page.$eval('main h2', (el) => {
  const vp = [...el.closest('header')!.querySelectorAll('dl > div')].find((d) => d.querySelector('dt')?.textContent === 'Viewport');
  return `${el.textContent} | ${vp?.querySelector('dd')?.textContent?.split(' · ')[0] ?? ''}`;
}).catch(() => '');
const identityIs = (want: string) => page.waitForFunction((w) => {
  const el = document.querySelector('main h2');
  const vp = el && [...el.closest('header')!.querySelectorAll('dl > div')].find((d) => d.querySelector('dt')?.textContent === 'Viewport');
  return el && `${el.textContent} | ${vp?.querySelector('dd')?.textContent?.split(' · ')[0] ?? ''}` === w;
}, { timeout: 15_000 }, want);

/** Text of the element, or '' when it is absent. */
const textOf = (sel: string) => page.$eval(sel, (el) => (el as HTMLElement).innerText).catch(() => '');

const textContent = (sel: string) => page.$eval(sel, (el) => el.textContent ?? '');

/** Opens one of the tabs of a project. */
const openTab = (on: Page, name: string) => on.locator(`::-p-xpath(//*[@role="tab"][normalize-space()="${name}"])`).click();

/** A page of its own at the given width, with nothing remembered from other tests. */
async function openAt(width: number): Promise<Page> {
  const touch = width < 1000;
  const p = await (await browser!.createBrowserContext()).newPage();
  await p.setViewport({ width, height: touch ? 844 : 900, isMobile: touch, hasTouch: touch });
  p.on('pageerror', (err) => (globalThis as any).__uiConsoleErrors.push(`${width} px: ${String(err)}`));
  return p;
}

async function openReview(runId = firstRunId): Promise<void> {
  await page.goto(`${API}/#/review?runId=${runId}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('main h2', { timeout: 30_000 });
  await page.waitForFunction(() => /\//.test(document.querySelector('main h2')?.textContent ?? ''), { timeout: 30_000 });
}

beforeAll(async () => {
  await ensureClientBuilt();
  t = await startTestDatabase();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-ui-'));
  const scriptsDir = path.join(dataDir, 'scripts');
  await mkdir(scriptsDir, { recursive: true });

  demo = spawn(process.execPath, ['--import', 'tsx', 'demo-site/serve.ts'], {
    cwd: repo, env: { ...process.env, DEMO_PORT: String(DEMO_PORT) }, stdio: 'ignore',
  });
  await waitFor(async () => (await fetch(`http://127.0.0.1:${DEMO_PORT}/`)).ok, 15_000, 'demo site did not start');

  server = spawn(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
    cwd: repo,
    env: {
      ...process.env, HOST: '127.0.0.1', PORT: String(API_PORT), DATABASE_URL: t.url, DATA_DIR: dataDir, SCRIPTS_DIR: scriptsDir,
      BROWSER_KEY: 'chromium-ui', SECRET_KEY: 'ui-test-secret-key-0123456789', WORKER_CONCURRENCY: '2', AI_ASSIST: 'false',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  await waitFor(async () => (await fetch(`${API}/api/health`)).ok, 60_000, 'API server did not start');

  await run(process.execPath, ['examples/seed-demo.mjs'], { API_URL: API, SCRIPTS_DIR: scriptsDir, DEMO_URL: `http://127.0.0.1:${DEMO_PORT}` });
  const project = (await api<any[]>('GET', '/api/projects')).find((p) => p.name === 'Demo Shop');
  const started = await api<{ id: string }>('POST', `/api/projects/${project.id}/runs`, { environment: 'demo' });
  firstRunId = started.id;
  await waitFor(async () => (await api('GET', `/api/runs/${firstRunId}`)).status === 'completed', 240_000, 'first run did not finish');

  browser = await puppeteer.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: process.env.CHROMIUM_NO_SANDBOX === 'true' ? ['--no-sandbox'] : [],
  });
  page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => consoleErrors.push(String(err)));
  // Anything the server's own security policy blocks, for example in the code editor or its workers.
  page.on('console', (msg) => { if (/Content Security Policy/i.test(msg.text())) consoleErrors.push(msg.text()); });
  (globalThis as any).__uiConsoleErrors = consoleErrors;
}, 600_000);

afterAll(async () => {
  await browser?.close();
  server?.kill();
  demo?.kill();
  await t?.stop();
});

describe('web UI', () => {
  it('shows a first-run capture at a sensible size even though no comparison ran', async () => {
    await openReview();
    const img = await page.waitForSelector('main img[alt="current"], main img[alt="Current"]', { timeout: 30_000 });
    await page.waitForFunction((el) => (el as HTMLImageElement).complete && (el as HTMLImageElement).naturalWidth > 1, {}, img);
    const box = await img!.boundingBox();
    expect(box).not.toBeNull();
    // Before the fix the fit maths used 1×1 and zoomed to 1600%.
    expect(box!.width).toBeGreaterThan(100);
    expect(box!.width).toBeLessThanOrEqual(1440);
    expect(await page.$eval('main h2', (el) => (el.closest('header') as HTMLElement).innerText)).toMatch(/viewport\s*(desktop|mobile) · \d+×\d+/i);
  });

  it('moves between captures with j and k', async () => {
    await openReview();
    const first = await identity();
    await page.keyboard.press('j');
    await waitFor(async () => (await identity()) !== first, 15_000, 'j did not move to the next capture');
    await page.keyboard.press('k');
    await identityIs(first);
  });

  it('opens the shortcut list with ? without typing ? into its search', async () => {
    await openReview();
    await page.keyboard.type('?');
    await page.waitForSelector('[role="dialog"][aria-label="Keyboard shortcuts"] input');
    expect(await page.$eval('[role="dialog"][aria-label="Keyboard shortcuts"] input', (el) => (el as HTMLInputElement).value)).toBe('');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[role="dialog"][aria-label="Keyboard shortcuts"]', { hidden: true });
  });

  it('promotes with p, a typed comment and Enter, then marks the capture as the current reference', async () => {
    await openReview();
    const title = await identity();
    await page.keyboard.press('p');
    const input = '[role="dialog"][aria-label="Promote to reference"] input';
    await page.waitForSelector(input);
    // The shortcut key must not land in the comment.
    expect(await page.$eval(input, (el) => (el as HTMLInputElement).value)).toBe('');
    await page.waitForFunction(() => /ready/.test(document.querySelector('[role="dialog"][aria-label="Promote to reference"]')?.textContent ?? ''));
    await page.type(input, 'baseline from ui test');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[role="dialog"][aria-label="Promote to reference"]', { hidden: true, timeout: 30_000 });

    const heads = await api<any[]>('GET', '/api/references');
    expect(heads.filter((h) => h.current_revision === 1).length).toBeGreaterThanOrEqual(1);

    // Re-open the same capture: it is now the reference, so no "no reference" banner or historical warning.
    await openReview();
    // Go to the top of the list first: the viewer may open on any capture, and j/k stop at the ends.
    for (let i = 0; i < 12; i++) await page.keyboard.press('k');
    await new Promise((r) => setTimeout(r, 300));
    for (let i = 0; i < 12 && (await identity()) !== title; i++) {
      const before = await identity();
      await page.keyboard.press('j');
      await waitFor(async () => (await identity()) !== before, 5_000, 'j did not move').catch(() => undefined);
    }
    expect(await identity()).toBe(title);
    await page.waitForFunction(() => /This capture is the current reference \(r1\)/.test(document.querySelector('main h2')?.closest('header')?.textContent ?? ''), { timeout: 15_000 });
    const header = await page.$eval('main h2', (el) => (el.closest('header') as HTMLElement).innerText);
    expect(header).not.toMatch(/Historical result/);
    expect(header).not.toMatch(/No reference yet/);
  });

  it('opens the scenario script with e, on the Code tab for a hand-written script', async () => {
    await openReview();
    await page.keyboard.press('e');
    await page.waitForFunction(() => location.hash.startsWith('#/projects?id='), { timeout: 15_000 });
    // Monaco is loaded on demand when the Code tab opens.
    await page.waitForSelector('.monaco-editor', { timeout: 60_000 });
    const active = await page.$$eval('[role="group"][aria-label="View"] button[aria-pressed="true"]', (els) => els.map((e) => e.textContent?.trim()));
    expect(active).toEqual(['Code']);
  });

  it('counts pending checkpoints once on the dashboard, not once per run', async () => {
    const project = (await api<any[]>('GET', '/api/projects')).find((p) => p.name === 'Demo Shop');
    const second = await api<{ id: string }>('POST', `/api/projects/${project.id}/runs`, { environment: 'demo' });
    await waitFor(async () => (await api('GET', `/api/runs/${second.id}`)).status === 'completed', 240_000, 'second run did not finish');
    const pendingLatest = (await api<any>('GET', `/api/captures?runId=${second.id}&limit=100`)).items
      .filter((c: any) => c.review_status === 'pending' && ['visual_change', 'missing_reference', 'unstable'].includes(c.status)).length;
    const dash = await api<any>('GET', '/api/dashboard');
    const row = (dash.projects ?? dash).find((p: any) => p.name === 'Demo Shop');
    expect(row.pending_review).toBe(pendingLatest);

    await page.goto(`${API}/#/dashboard`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction((n) => document.body.innerText.includes(`${n} checkpoint`), { timeout: 15_000 }, pendingLatest);
  });

  it('shows how much waits for review in the navigation, and how each scenario did in the last run', async () => {
    await page.goto(`${API}/#/dashboard`);
    const waiting = (await api<any>('GET', '/api/dashboard')).projects.reduce((n: number, p: any) => n + p.pending_review, 0);
    expect(waiting).toBeGreaterThan(0);
    await page.waitForSelector(`::-p-xpath(//nav//button[normalize-space()="Review${waiting} waiting"])`, { timeout: 15_000 });

    const project = (await api<any[]>('GET', '/api/projects')).find((p) => p.name === 'Demo Shop');
    await page.goto(`${API}/#/projects?id=${project.id}`);
    // Most of its checkpoints have no reference yet, which weighs more than the one that passed.
    await page.waitForFunction(() => /missing reference/.test(document.querySelector('tbody')?.textContent ?? ''), { timeout: 15_000 });
  });

  it('takes back an approval with Ctrl+Z or Undo, and offers to promote what was approved once all is decided', async () => {
    const captures = async () => (await api<any>('GET', `/api/captures?runId=${firstRunId}&limit=100`)).items as any[];
    const status = async (id: string) => (await captures()).find((c) => c.id === id).review_status;
    const waiting = (await captures()).filter((c) => c.review_status === 'pending' && c.status === 'missing_reference').map((c) => c.id as string);
    const id = waiting[0];
    const undo = '::-p-xpath(//section[@aria-label="Comparison"]//button[normalize-space()="Undo"])';
    await page.goto(`${API}/#/review?runId=${firstRunId}&capture=${id}`, { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    for (const back of ['key', 'button']) {
      await page.waitForFunction((c) => location.hash.includes(c) && document.querySelector('main h2'), { timeout: 15_000 }, id);
      await page.keyboard.press('a');
      const button = await page.waitForSelector(undo, { timeout: 15_000 });
      expect(await status(id)).toBe('approved');
      if (back === 'key') { await page.keyboard.down('Control'); await page.keyboard.press('z'); await page.keyboard.up('Control'); } else await button!.click();
      await waitFor(async () => (await status(id)) === 'pending', 10_000, `the ${back} did not undo the approval`);
      // The capture is open again, and there is nothing more to undo.
      await page.waitForSelector(undo, { hidden: true });
      await waitFor(() => page.evaluate((c) => !!document.querySelector(`[data-capture="${c}"] [aria-current]`), id), 10_000, 'undo did not go back to the capture');
    }

    await api('POST', '/api/captures/review', { captureIds: waiting, decision: 'approved' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.locator(`::-p-xpath(//button[normalize-space()="Promote ${waiting.length} approved"])`).click();
    await page.waitForFunction((n) => document.querySelector('[role="dialog"]')?.textContent?.includes(`Promote ${n} reference`), { timeout: 15_000 }, waiting.length);
    await page.keyboard.press('Escape');
    await api('POST', '/api/captures/review', { captureIds: waiting, decision: 'pending' });
  });

  it('opens on the dashboard, finds projects and runs with Ctrl+K, and remembers the environment', async () => {
    const other = await api<{ id: string }>('POST', '/api/projects', { name: 'Two places', settings: { environments: { alpha: { baseUrl: 'http://127.0.0.1:1' }, beta: { baseUrl: 'http://127.0.0.1:2' } } } });
    await api('POST', `/api/projects/${other.id}/scenarios`, { name: 'Two places', scriptPath: 'demo-shop.mjs', tags: [], viewports: ['desktop'] });
    const p = await openAt(1440);
    await p.goto(`${API}/`, { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('::-p-xpath(//h1[normalize-space()="Dashboard"])', { timeout: 15_000 });
    await p.waitForSelector('::-p-xpath(//button[normalize-space()="Start the first run"])');

    const jump = async (words: string, first: RegExp) => {
      await p.keyboard.down('Control'); await p.keyboard.press('k'); await p.keyboard.up('Control');
      await p.waitForSelector('[role="combobox"]');
      await p.keyboard.type(words);
      await p.waitForFunction((r) => new RegExp(r).test(document.querySelector('[role="option"][aria-selected="true"]')?.textContent ?? ''), { timeout: 10_000 }, first.source);
      await p.keyboard.press('Enter');
    };
    await jump('places two', /^Two places/);
    await p.waitForFunction((id) => location.hash === `#/projects?id=${id}`, {}, other.id);
    await p.waitForSelector('select[aria-label="Environment"]');
    await p.select('select[aria-label="Environment"]', 'beta');
    await p.reload({ waitUntil: 'domcontentloaded' });
    await p.waitForSelector('select[aria-label="Environment"]');
    expect(await p.$eval('select[aria-label="Environment"]', (el) => (el as HTMLSelectElement).value)).toBe('beta');

    await jump('run demo shop', /^Run of Demo Shop/);
    await p.waitForFunction(() => location.hash.startsWith('#/runs?id='));
    await p.waitForSelector('select[aria-label="Project"] option:nth-child(3)');
    await p.select('select[aria-label="Project"]', other.id);
    await p.waitForFunction(() => /No runs yet/.test(document.querySelector('main')?.textContent ?? ''), { timeout: 10_000 });
    await p.browserContext().close();
    await api('DELETE', `/api/projects/${other.id}`, { name: 'Two places' });
  });

  it('zooms at the pointer, also from an image that is narrower than its pane', async () => {
    const mobile = (await api<any>('GET', `/api/captures?runId=${firstRunId}`)).items.find((c: any) => c.viewport === 'mobile' && c.key === 'login-form');
    const p = await openAt(1440);
    await p.goto(`${API}/#/review?runId=${firstRunId}&capture=${mobile.id}`);
    const img = await p.waitForSelector('[data-scroller] img');
    await p.waitForFunction((el) => (el as HTMLImageElement).complete && el!.getBoundingClientRect().width > 50, {}, img);
    const pane = (await (await p.$('[data-scroller]'))!.boundingBox())!;
    const before = (await img!.boundingBox())!;
    expect(Math.abs((before.x + before.width / 2) - (pane.x + pane.width / 2)), 'in the middle').toBeLessThan(3);

    // Far enough from the edges that the pane can scroll the point back under the pointer.
    const at = { x: pane.x + pane.width / 2, y: pane.y + pane.height / 2 };
    const under = (b: { x: number; y: number; width: number; height: number }) => ({ x: (at.x - b.x) / b.width, y: (at.y - b.y) / b.height });
    const [from, start] = [under(before), before.width];
    await p.mouse.move(at.x, at.y);
    for (let i = 0; i < 12; i++) await p.mouse.wheel({ deltaY: -200 });
    await p.waitForFunction((el, w) => el!.getBoundingClientRect().width > w, { timeout: 10_000 }, img, pane.width * 1.2);
    await new Promise((r) => setTimeout(r, 300));
    const after = (await img!.boundingBox())!;
    expect(after.width).toBeGreaterThan(start);
    expect(Math.abs(under(after).x - from.x)).toBeLessThan(0.02);
    expect(Math.abs(under(after).y - from.y)).toBeLessThan(0.02);
    await p.close();
  });

  it('explains mistakes when creating a project, clears them once fixed, and saves repeatability settings', async () => {
    const press = (label: string) => page.evaluate((l) => {
      const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.trim().endsWith(l));
      if (!b) throw new Error(`no button "${l}"`);
      b.click();
    }, label);
    const shows = (text: string) => page.waitForFunction((x) => document.body.innerText.includes(x), { timeout: 15_000 }, text);
    const fill = async (selector: string, value: string) => {
      await page.$eval(selector, (el) => { (el as HTMLInputElement).focus(); (el as HTMLInputElement).select(); });
      await page.keyboard.type(value);
    };
    const settings = async () => (await api<any[]>('GET', '/api/projects')).find((p) => p.name === 'Setup check')?.settings;

    await page.goto(`${API}/#/projects`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.body.innerText.includes('New project'));
    await press('New project');
    await fill('input[placeholder="Project name"]', 'Setup check');
    await fill('form textarea', 'http://localhost:4040');
    await press('Create');
    await shows('Give each environment a name');
    await fill('form textarea', 'dev=localhost:4040');
    await press('Create');
    await shows('needs a full web address');
    await fill('form textarea', 'dev=http://localhost:4040/');
    await press('Create');
    await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Setup check', { timeout: 15_000 });
    expect(await page.evaluate(() => document.body.innerText)).not.toMatch(/needs a full web address|validation_failed/);
    const created = await settings();
    expect(created).toMatchObject({ randomSeed: 42, environments: { dev: { baseUrl: 'http://localhost:4040' } } });
    expect(created.frozenTime).toMatch(/T12:00:00\.000Z$/);

    await openTab(page, 'Settings');
    await page.waitForSelector('input[name="maxMismatchPct"]');
    await fill('input[name="maxMismatchPct"]', '0.5');
    await fill('input[name="randomSeed"]', '7');
    await press('Save settings');
    await waitFor(async () => (await settings()).randomSeed === 7, 15_000, 'settings were not saved');
    // Fields that were not touched keep their exact values.
    expect(await settings()).toMatchObject({ randomSeed: 7, frozenTime: created.frozenTime, comparison: { maxMismatchPct: 0.5, colorThreshold: 0.1 } });
  });

  it('goes from a pasted list of pages to approved references that pass on the next run', async () => {
    const project = await api<any>('POST', '/api/projects', {
      name: 'Pasted pages', settings: { environments: { demo: { baseUrl: `http://127.0.0.1:${DEMO_PORT}` } }, frozenTime: '2026-01-01T00:00:00.000Z', randomSeed: 42 },
    });
    const button = (label: string) => page.waitForFunction((l) => [...document.querySelectorAll('button')]
      .find((b) => !b.disabled && b.textContent?.trim().startsWith(l)), { timeout: 60_000 }, label);
    const press = async (label: string) => (await button(label)).evaluate((b) => (b as HTMLButtonElement).click());
    const shows = (text: string) => page.waitForFunction((x) => document.body.innerText.includes(x), { timeout: 60_000 }, text);
    const paste = async (text: string) => {
      await page.$eval('textarea[name="pages"]', (el) => { (el as HTMLTextAreaElement).focus(); (el as HTMLTextAreaElement).select(); });
      await page.keyboard.type(text);
    };

    // An empty project shows the form straight away.
    await page.goto(`${API}/#/projects?id=${project.id}`, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('textarea[name="pages"]');
    await paste('/, Shop front\nhttp://elsewhere.test/x');
    await shows('not part of any');
    await shows('Fix 1 line first');
    await paste('/, Shop front\n/login');
    await shows('2 pages × 2 sizes = 4 screenshots');
    await press('Add pages and run');
    await button('Review 4 new screenshots');
    await press('Review 4 new screenshots');
    await shows('applies to 4 selected');
    await press('Promote to reference');
    // Enter does nothing until the list is there: nobody confirms what they have not seen.
    await shows('4 to promote');
    await page.keyboard.press('Enter');
    await shows('Promoted 4 references');

    const again = await api<{ id: string }>('POST', `/api/projects/${project.id}/runs`, { environment: 'demo' });
    await waitFor(async () => (await api('GET', `/api/runs/${again.id}`)).status === 'completed', 120_000, 'second run did not finish');
    expect(await api('GET', `/api/runs/${again.id}/verdict`)).toMatchObject({ verdict: 'pass', captureCounts: { passed: 4 } });

    // Taking a screen size off a scenario leaves its approved page unchecked: the run says so until it is retired.
    const front = (await api<any>('GET', `/api/projects/${project.id}`)).scenarios.find((x: any) => x.name === 'Shop front');
    const captureFront = async (viewports: string[]) => {
      await api('PATCH', `/api/scenarios/${front.id}`, { viewports });
      const r = await api<{ id: string }>('POST', `/api/projects/${project.id}/runs`, { environment: 'demo', scenarioIds: [front.id] });
      await waitFor(async () => (await api('GET', `/api/runs/${r.id}`)).status === 'completed', 60_000, 'run did not finish');
      return r.id;
    };
    const verdictOf = async (id: string) => (await api<any>('GET', `/api/runs/${id}/verdict`)).verdict;
    const partial = await captureFront(['desktop']);
    expect(await verdictOf(partial)).toBe('incomplete');
    await page.goto(`${API}/#/runs?id=${partial}`, { waitUntil: 'domcontentloaded' });
    await shows('1 approved page was not captured');
    await page.click('button[aria-label="Retire Shop front shop-front mobile"]');
    await page.waitForSelector('[role="dialog"], [role="alertdialog"]');
    await page.evaluate(() => [...document.querySelectorAll('[role="dialog"] button, [role="alertdialog"] button')]
      .find((b) => b.textContent?.trim() === 'Retire')!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await page.waitForFunction(() => !document.body.innerText.includes('not captured'), { timeout: 15_000 });
    expect(await verdictOf(partial)).toBe('pass');
    // Captured again, it is expected again.
    expect(await verdictOf(await captureFront(['desktop', 'mobile']))).toBe('pass');
    expect(await verdictOf(await captureFront(['desktop']))).toBe('incomplete');

    // A mistyped page is pointed out before anyone approves it.
    const typo = await api<any>('POST', `/api/projects/${project.id}/pages`, { pages: [{ path: '/no-such-page' }], viewports: ['desktop'], environment: 'demo' });
    await page.goto(`${API}/#/runs?id=${typo.runId}`, { waitUntil: 'domcontentloaded' });
    await shows('1 item opened an error page');

    // The form now says these pages are covered.
    await page.goto(`${API}/#/projects?id=${project.id}`, { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await press('Add pages');
    await page.waitForSelector('textarea[name="pages"]');
    await shows('already in “Shop front”, will be skipped');
  });

  it('shows what was added or removed when a page changes height', async () => {
    const project = await api<any>('POST', '/api/projects', {
      // Even a generous allowance must not hide a size change.
      name: 'Growing page', settings: { environments: { demo: { baseUrl: `http://127.0.0.1:${DEMO_PORT}` } }, comparison: { maxMismatchPct: 50 } },
    });
    const scenario = await api<any>('POST', `/api/projects/${project.id}/scenarios`, { name: 'Tall', scriptPath: 'tall.mjs', viewports: ['desktop'], createTemplate: true });
    const capture = async (rows: number[]) => {
      const html = `<body style="margin:0">${rows.map((i) => `<div style="height:200px;background:hsl(${i * 40} 60% 70%)"></div>`).join('')}</body>`;
      await api('PUT', `/api/scenarios/${scenario.id}/steps`, { spec: { name: 'Tall', tags: [], viewports: ['desktop'], steps: [
        { type: 'customJs', code: `await page.setContent(${JSON.stringify(html)});` }, { type: 'capture', key: 'tall', fullPage: true, mask: [] },
      ] } });
      const run = await api<any>('POST', `/api/projects/${project.id}/runs`, { environment: 'demo' });
      await waitFor(async () => (await api('GET', `/api/runs/${run.id}`)).status === 'completed', 60_000, 'run did not finish');
      return (await api<any>('GET', `/api/captures?runId=${run.id}`)).items[0];
    };
    const first = await capture([0, 1, 2, 3, 4, 5]);
    await api('POST', '/api/promotions', { items: [{ captureId: first.id, expectedRevision: 0 }], comment: 'base' });

    const taller = await capture([0, 1, 2, 3, 4, 5, 6]);
    expect(taller).toMatchObject({ status: 'visual_change', regions: [{ x: 0, y: 1200, width: 1440, height: 200 }] });
    expect(taller.mismatch_pct).toBeCloseTo(100 / 7, 3);
    const shorter = await capture([0, 1, 2, 3, 4]);
    expect(shorter).toMatchObject({ status: 'visual_change', regions: [{ x: 0, y: 1000, width: 1440, height: 200 }] });

    // The removed part lies below the current image; the canvas must be tall enough to show it.
    const open = async (runId: string, mode: string) => {
      await page.evaluate((m) => { localStorage.setItem('vr.review.quick', '"all"'); localStorage.setItem('vr.review.mode', JSON.stringify(m)); }, mode);
      await page.goto(`${API}/#/review?runId=${runId}`, { waitUntil: 'domcontentloaded' });
      await page.reload({ waitUntil: 'networkidle0' });
      await page.waitForSelector('[data-scroller] img');
    };
    await page.goto(`${API}/`, { waitUntil: 'domcontentloaded' });
    await open(taller.run_id, 'three');
    await page.waitForFunction(() => document.body.innerText.includes('200 px taller'), { timeout: 15_000 });
    await open(shorter.run_id, 'highlight');
    await page.waitForFunction(() => document.body.innerText.includes('200 px shorter'), { timeout: 15_000 });
    const ratio = await page.$eval('[data-scroller] > div', (el) => el.clientHeight / el.clientWidth);
    expect(ratio).toBeCloseTo(1200 / 1440, 2);
    await open(shorter.run_id, 'slider');
    const clips = await page.$$eval('[data-scroller] img', (els) => els.map((e) => [e.getAttribute('alt'), getComputedStyle(e.parentElement!.parentElement!).clipPath]));
    expect(clips).toEqual([['reference', 'inset(0px 50% 0px 0px)'], ['current', 'inset(0px 0px 0px 50%)']]);

    // A section removed near the top: only it is marked, and the content below lines up with the reference again.
    const moved = await capture([0, 2, 3, 4, 5]);
    expect(moved).toMatchObject({ regions: [{ x: 0, y: 200, width: 1440, height: 200 }], alignment: { y: 200, height: 200, kind: 'removed' } });
    await open(moved.run_id, 'side');
    const bottoms = await page.$$eval('[data-scroller]', (els) => els.map((el) => {
      const imgs = [...el.querySelectorAll('img')];
      return Math.round(imgs[imgs.length - 1].getBoundingClientRect().bottom - el.getBoundingClientRect().top);
    }));
    expect(bottoms).toHaveLength(2);
    expect(Math.abs(bottoms[0] - bottoms[1])).toBeLessThanOrEqual(1);
    await open(moved.run_id, 'highlight');
    const inserted = await capture([0, 8, 1, 2, 3, 4, 5]);
    expect(inserted).toMatchObject({ regions: [{ x: 0, y: 200, width: 1440, height: 200 }], alignment: { y: 200, height: 200, kind: 'added' } });
    await open(inserted.run_id, 'three');
  }, 180_000);

  it('offers the same change on several pages as one decision', async () => {
    const project = await api<any>('POST', '/api/projects', { name: 'Shared header', settings: { environments: { demo: { baseUrl: `http://127.0.0.1:${DEMO_PORT}` } } } });
    const scenario = await api<any>('POST', `/api/projects/${project.id}/scenarios`, { name: 'Site', scriptPath: 'site.mjs', viewports: ['desktop'], createTemplate: true });
    const capture = async (header: string, extra: string) => {
      const steps = ['home', 'about', 'contact'].flatMap((key, i) => {
        const html = `<body style="margin:0"><div style="height:64px;background:${header}"></div><div style="height:300px;background:hsl(${i * 90} 60% 70%)"></div>`
          + `<div style="height:80px;background:${key === 'contact' ? extra : 'white'}"></div></body>`;
        return [{ type: 'customJs', code: `await page.setContent(${JSON.stringify(html)});` }, { type: 'capture', key, fullPage: false, mask: [] }];
      });
      await api('PUT', `/api/scenarios/${scenario.id}/steps`, { spec: { name: 'Site', tags: [], viewports: ['desktop'], steps } });
      const run = await api<any>('POST', `/api/projects/${project.id}/runs`, { environment: 'demo' });
      await waitFor(async () => (await api('GET', `/api/runs/${run.id}`)).status === 'completed', 60_000, 'run did not finish');
      return (await api<any>('GET', `/api/captures?runId=${run.id}`)).items as any[];
    };
    const first = await capture('navy', 'white');
    await api('POST', '/api/promotions', { items: first.map((c) => ({ captureId: c.id, expectedRevision: 0 })), comment: 'base' });
    // The header changes everywhere; the contact page also changes in another way and must be looked at separately.
    const changed = await capture('crimson', 'gold');
    expect(changed.map((c) => c.status)).toEqual(['visual_change', 'visual_change', 'visual_change']);
    await page.goto(`${API}/`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => localStorage.setItem('vr.review.quick', '"all"'));
    await page.goto(`${API}/#/review?runId=${changed[0].run_id}`, { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'networkidle0' });
    for (let i = 0; i < 3; i++) {
      if (await page.evaluate(() => document.body.innerText.includes('Exactly the same change appears in 1 other capture'))) break;
      await page.keyboard.press('j');
      await new Promise((r) => setTimeout(r, 300));
    }
    await page.locator('::-p-xpath(//button[normalize-space()="Select all 2"])').click();
    await page.locator('::-p-xpath(//button[normalize-space()="Promote to reference"])').click();
    await page.waitForFunction(() => /2 to promote/.test(document.querySelector('[role="dialog"]')?.textContent ?? ''), { timeout: 15_000 });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.body.innerText.includes('Promoted 2 references'), { timeout: 15_000 });
    const heads = await api<any[]>('GET', `/api/references?projectId=${project.id}`);
    expect(Object.fromEntries(heads.map((h) => [h.key, h.current_revision]))).toEqual({ home: 2, about: 2, contact: 1 });
  }, 120_000);

  it('can be used with the keyboard alone', async () => {
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim() ?? '');
    const inDialog = () => page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'));
    await page.evaluate(() => localStorage.setItem('vr.review.quick', '"all"'));
    await openReview();
    // Loaded afresh: changing only the address shows the previous run's capture until the list of this one arrives.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('button[title^="Previous"]');

    // Tab stays inside an open dialog, in both directions, and the focus goes back where it was.
    await page.focus('button[title^="Previous"]');
    await page.keyboard.type('?');
    await page.waitForSelector('[role="dialog"][aria-label="Keyboard shortcuts"]');
    for (let i = 0; i < 6; i++) { await page.keyboard.press('Tab'); expect(await inDialog()).toBe(true); }
    await page.keyboard.down('Shift');
    for (let i = 0; i < 6; i++) { await page.keyboard.press('Tab'); expect(await inDialog()).toBe(true); }
    await page.keyboard.up('Shift');
    await page.keyboard.press('Escape');
    await page.waitForSelector('[role="dialog"]', { hidden: true });
    expect(await page.evaluate(() => document.activeElement?.getAttribute('title'))).toMatch(/^Previous/);

    // Shortcuts go on working after a checkbox was ticked, and the open capture is announced.
    await page.focus('input[aria-label^="Select desktop"]');
    await page.keyboard.press('Space');
    const before = await textContent('main [role="status"]');
    await page.keyboard.press('j');
    await waitFor(async () => (await textContent('main [role="status"]')) !== before, 10_000, 'j did nothing while a checkbox had the focus');

    // Each capture in the list is a control of its own that says what it opens, and the tab's title follows.
    const other = await page.$('[data-capture] button:not([aria-current])');
    const name = await other!.evaluate((el) => el.textContent!);
    expect(name).toMatch(/^(desktop|mobile), [\w-]+, .+, /);
    await other!.focus();
    await page.keyboard.press('Enter');
    await waitFor(() => other!.evaluate((el) => el.getAttribute('aria-current') === 'true'), 10_000, 'Enter did not open the capture');
    const [viewport, checkpoint] = name.split(', ');
    await waitFor(async () => (await page.title()) === `${checkpoint}, ${viewport} · Review · Visual Regression`, 5_000, 'the title does not name the capture');

    // The capture list can be resized.
    const handle = '[role="separator"][aria-label="Resize capture list"]';
    const width = () => page.$eval(handle, (el) => Number(el.getAttribute('aria-valuenow')));
    const old = await width();
    await page.focus(handle);
    await page.keyboard.press('ArrowRight');
    await waitFor(async () => (await width()) === old + 20, 5_000, 'the arrow key did not resize the list');

    // Single-key shortcuts can be turned off, so that a stray key approves nothing.
    await page.keyboard.type('?');
    await page.locator('[role="dialog"] input[type="checkbox"]').click();
    await page.keyboard.press('Escape');
    const now = await textContent('main [role="status"]');
    await page.keyboard.press('j');
    await page.keyboard.press('p');
    await new Promise((r) => setTimeout(r, 500));
    expect([await textContent('main [role="status"]'), await page.$('[role="dialog"]')]).toEqual([now, null]);
    await page.evaluate(() => localStorage.removeItem('vr.review.singleKeys'));

    // A reference can be opened from the table.
    await page.evaluate(() => localStorage.setItem('vr.refs.view', '"table"'));
    await page.goto(`${API}/#/references`, { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'networkidle0' });
    await page.focus('tbody button');
    await page.keyboard.press('Enter');
    await page.waitForSelector('tbody button[aria-pressed="true"]');
    expect(await focused()).not.toBe('');
    await page.evaluate(() => localStorage.removeItem('vr.refs.view'));
  }, 120_000);

  it('has no accessibility problems that can be found automatically and never scrolls sideways, at any width, in either theme', async () => {
    const axe = await readFile(path.join(repo, 'node_modules', 'axe-core', 'axe.min.js'), 'utf8');
    const project = (await api<any[]>('GET', '/api/projects')).find((p) => p.name === 'Shared header') ?? (await api<any[]>('GET', '/api/projects'))[0];
    const scenario = (await api<any>('GET', `/api/projects/${project.id}`)).scenarios[0];
    const captureId = (await api<any>('GET', `/api/captures?runId=${firstRunId}`)).items[0].id;
    const routes = ['dashboard', 'projects', `projects?id=${project.id}`, `projects?id=${project.id}&tab=insights`, `projects?id=${project.id}&tab=access`, `projects?id=${project.id}&tab=settings`,
      `projects?id=${project.id}&scenario=${scenario.id}`, 'runs', `runs?id=${firstRunId}`, `review?runId=${firstRunId}`, `review?runId=${firstRunId}&capture=${captureId}`, 'references', 'monitor', 'admin'];
    const problems: string[] = [];
    const visit = async (width: number) => {
      const p = await openAt(width);
      const scan = async (where: string) => {
        await p.evaluate(axe);
        const found = await p.evaluate(async () => (await (window as any).axe.run(document, {
          runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'],
        })).violations.flatMap((v: any) => v.nodes.map((n: any) => `${v.id} | ${n.target.join(' ')} | ${n.html.slice(0, 160)} | ${n.any[0]?.message ?? n.all[0]?.message ?? ''}`)));
        problems.push(...found.map((f: string) => `${where}: ${f}`));
        const over = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
        if (over > 0) problems.push(`${where}: scrolls sideways by ${over} px`);
        // A strip that overflows by a few pixels gets a scrollbar of its own, which headless screenshots do not show.
        const strips = await p.evaluate(() => [...document.querySelectorAll('[role="tablist"]')].filter((el) => el.scrollHeight > el.clientHeight).length);
        if (strips) problems.push(`${where}: the tabs scroll up and down`);
      };
      await p.goto(`${API}/`, { waitUntil: 'domcontentloaded' });
      for (const theme of ['light', 'dark']) {
        for (const route of routes) {
          await p.evaluate((x) => localStorage.setItem('vr.theme', x), theme);
          await p.goto(`${API}/#/${route}`, { waitUntil: 'domcontentloaded' });
          await p.reload({ waitUntil: 'networkidle0' });
          // Nothing below counts for a page that did not render.
          await p.waitForFunction(() => { const s = document.querySelector('#root')?.textContent ?? ''; return s.length > 20 && !/Loading/.test(s); }, { timeout: 15_000 });
          expect(await p.evaluate(() => document.documentElement.classList.contains('dark')), `${theme} theme`).toBe(theme === 'dark');
          const where = `${width} px ${theme} ${route}`;
          await scan(where);
          if (width >= 1280 && route === `review?runId=${firstRunId}`) {
            // The open capture may already be approved by an earlier test; the others are not.
            await p.locator('::-p-xpath(//button[normalize-space()="Select all eligible"])').click();
            await p.keyboard.press('p');
            await p.waitForFunction(() => /ready|excluded/.test(document.querySelector('[role="dialog"]')?.textContent ?? ''));
            await scan(`${where} promote dialog`);
            await p.keyboard.press('Escape');
            await p.locator('button[aria-label="More actions"]').click();
            await p.locator('::-p-xpath(//*[@role="menuitem"][contains(., "Ignore part of this page")])').click();
            await p.waitForSelector('[data-area-layer]');
            await scan(`${where} ignoring an area`);
          }
        }
      }
      await p.browserContext().close();
    };
    await Promise.all([390, 820, 1440].map(visit));
    expect(problems.join('\n')).toBe('');
  }, 420_000);

  it('keeps the checkpoint readable next to a long scenario name, on a phone too', async () => {
    const [capture] = (await api<any>('GET', `/api/captures?runId=${firstRunId}`)).items;
    const cut = (el: Element) => el.scrollWidth > el.clientWidth;
    for (const width of [390, 820]) {
      const p = await openAt(width);
      await p.setRequestInterception(true);
      p.on('request', (r) => void (async () => {
        if (!/\/api\/captures\?/.test(r.url())) return r.continue();
        const body = await (await fetch(r.url())).json() as any;
        for (const c of body.items) { c.scenario_name = 'A very long scenario name that cannot fit in any list'; c.key = 'payment-summary'; }
        return r.respond({ contentType: 'application/json', body: JSON.stringify(body) });
      })());
      await p.goto(`${API}/#/review?runId=${firstRunId}`, { waitUntil: 'domcontentloaded' });
      const name = await p.waitForSelector('::-p-xpath(//span[text()="payment-summary"][not(ancestor::h2)])');
      expect(await name!.evaluate(cut), `list at ${width} px`).toBe(false);
      await p.goto(`${API}/#/review?runId=${firstRunId}&capture=${capture.id}`);
      const title = await p.waitForSelector('::-p-xpath(//h2/span[text()="payment-summary"])');
      expect(await title!.evaluate(cut), `title at ${width} px`).toBe(false);
      await p.browserContext().close();
    }
  }, 120_000);

  it('shows whether notifications arrive, and sends a test message', async () => {
    const p = await openAt(1280);
    let status: object = {};
    let result: object = {};
    await p.setRequestInterception(true);
    p.on('request', (r) => {
      const answer = /\/api\/notifications$/.test(r.url()) ? status : /\/api\/notifications\/test$/.test(r.url()) ? result : null;
      void (answer ? r.respond({ contentType: 'application/json', body: JSON.stringify(answer) }) : r.continue());
    });
    const shows = (text: string) => p.waitForFunction((x) => document.querySelector('section[aria-label="Notifications"]')?.textContent?.includes(x), { timeout: 15_000 }, text);
    const open = async (s: object) => { status = { runs: 'scheduled', format: 'json', signed: false, last_sent: null, waiting: 0, given_up: 0, error: null, ...s }; await p.goto('about:blank'); await p.goto(`${API}/#/admin`); };
    await open({ enabled: false });
    await shows('Set NOTIFY_WEBHOOK_URL on the server');
    await open({ enabled: true, waiting: 1, given_up: 1, error: 'the receiver answered 500' });
    await shows('2 messages not delivered: the receiver answered 500. The server keeps trying.');
    const send = () => p.locator('::-p-xpath(//button[normalize-space()="Send a test message"])').click();
    result = { sent: false, error: 'the receiver answered 404' };
    await send();
    await shows('The test message failed: the receiver answered 404');
    result = { sent: true, error: null };
    await send();
    await shows('The receiver accepted the test message.');
    await p.browserContext().close();
  }, 60_000);

  it('ignores an area drawn on a screenshot from the next run on, and compares it again when asked', async () => {
    const project = await api<any>('POST', '/api/projects', { name: 'Adverts', settings: { environments: { demo: { baseUrl: `http://127.0.0.1:${DEMO_PORT}` } } } });
    const scenario = await api<any>('POST', `/api/projects/${project.id}/scenarios`, { name: 'Advert', scriptPath: 'advert.mjs', viewports: ['desktop'], createTemplate: true });
    const run = async (colour: string) => {
      const html = `<body style="margin:0;background:white"><div style="position:absolute;left:200px;top:100px;width:300px;height:100px;background:${colour}"></div></body>`;
      await api('PUT', `/api/scenarios/${scenario.id}/steps`, { spec: { name: 'Advert', tags: [], viewports: ['desktop'], steps: [
        { type: 'customJs', code: `await page.setContent(${JSON.stringify(html)});` }, { type: 'capture', key: 'page', fullPage: false, mask: [] },
      ] } });
      const { id } = await api<any>('POST', `/api/projects/${project.id}/runs`, { environment: 'demo' });
      await waitFor(async () => (await api('GET', `/api/runs/${id}`)).status === 'completed', 60_000, 'run did not finish');
      return (await api<any>('GET', `/api/captures?runId=${id}`)).items[0];
    };
    const first = await run('red');
    await api('POST', '/api/promotions', { items: [{ captureId: first.id, expectedRevision: 0 }], comment: 'base' });
    const changed = await run('blue');
    expect(changed.status).toBe('visual_change');

    const p = await openAt(1440);
    const click = (text: string) => p.locator(`::-p-xpath(//button[normalize-space()="${text}"])`).click();
    const areas = () => api<any[]>('GET', `/api/captures/${changed.id}/ignored-areas`);
    await p.goto(`${API}/#/review?runId=${changed.run_id}&capture=${changed.id}`);
    await p.locator('button[aria-label="More actions"]').click();
    await p.locator('::-p-xpath(//*[@role="menuitem"][contains(., "Ignore part of this page")])').click();
    const layer = await p.waitForSelector('[data-area-layer]');
    const at = await layer!.evaluate((el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, scale: r.width / 1440 }; });
    await p.mouse.move(at.x + 190 * at.scale, at.y + 90 * at.scale);
    await p.mouse.down();
    await p.mouse.move(at.x + 510 * at.scale, at.y + 210 * at.scale, { steps: 5 });
    await p.mouse.up();
    // While drawing, the shortcuts for decisions do nothing.
    await p.keyboard.press('a');
    await click('Ignore this area');
    await waitFor(async () => (await areas()).length === 1, 10_000, 'the area was not saved');
    const [drawn] = await areas();
    for (const [key, value] of Object.entries({ x: 190, y: 90, width: 320, height: 120 })) expect(Math.abs(drawn[key] - value), key).toBeLessThanOrEqual(4);
    expect((await api<any>('GET', `/api/captures?runId=${changed.run_id}`)).items[0]).toMatchObject({ status: 'visual_change', review_status: 'pending' });

    // The next run leaves it out, and says so on the capture.
    const next = await run('green');
    expect(next).toMatchObject({ status: 'passed', mismatch_pixels: 0, raw_mismatch_pixels: 30_000 });
    await p.goto(`${API}/#/review?runId=${next.run_id}&capture=${next.id}`);
    await p.waitForSelector('[title*="ignored area"]');

    // Compared again; then the same with the keyboard's way in: the numbers of the change.
    await p.goto(`${API}/#/review?runId=${changed.run_id}&capture=${changed.id}`);
    await p.waitForFunction(() => /changed/.test(document.querySelector('main h2')?.closest('header')?.textContent ?? ''));
    await p.locator('button[aria-label="More actions"]').click();
    await p.locator('::-p-xpath(//*[@role="menuitem"][contains(., "Ignore part of this page")])').click();
    await p.locator('::-p-xpath(//button[starts-with(normalize-space(), "Compare again")])').click();
    await waitFor(async () => (await areas()).length === 0, 10_000, 'the area was not removed');
    await click('Use the change');
    // Changed regions are found in blocks of 8 pixels, so the box can be a little larger than the change.
    expect(await p.$$eval('section[aria-label="Ignored areas"] input[type="number"]', (els) => els.map((e) => (e as HTMLInputElement).value))).toEqual(['200', '96', '304', '104']);
    await p.browserContext().close();
  }, 240_000);

  it('gives the screenshots most of the window, with the details in a panel and warnings always in view', async () => {
    const p = await openAt(1440);
    await p.goto(`${API}/#/review?runId=${firstRunId}`, { waitUntil: 'domcontentloaded' });
    await p.waitForSelector('[data-scroller] img', { timeout: 30_000 });
    expect(await p.$eval('[data-scroller]', (el) => el.clientHeight)).toBeGreaterThanOrEqual(630); // 70% of 900
    const details = 'aside[aria-label="Details"]';
    expect(await p.$(details)).toBeNull();
    // The first capture that has no reference says so while the panel is closed.
    for (let i = 0; i < 12 && !(await p.evaluate(() => /No reference yet/.test(document.querySelector('main h2')?.closest('header')?.textContent ?? ''))); i++) {
      await p.keyboard.press('j');
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(await p.$eval('main h2', (el) => el.closest('header')!.textContent)).toMatch(/No reference yet/);
    await p.keyboard.press('i');
    await p.waitForSelector(details);
    await p.keyboard.press('i');
    await p.waitForSelector(details, { hidden: true });
    await p.browserContext().close();
  }, 60_000);

  it('can be used to approve a change on a phone', async () => {
    const run = await api<any>('GET', `/api/runs/${firstRunId}`);
    const p = await openAt(390);
    const press = (label: string) => p.locator(`::-p-xpath(//button[normalize-space()="${label}"])`).click();
    await p.goto(`${API}/#/runs`, { waitUntil: 'domcontentloaded' });
    await p.locator(`section[aria-label="Runs"] ::-p-xpath(//button[contains(., "${run.project_name}")])`).click();
    await press('Open in review');
    const list = 'section[aria-label="Captures"]';
    await p.waitForSelector(`${list} img`);
    expect(await p.$('main h2')).toBeNull(); // the list on its own, until a capture is opened
    const pending = (await api<any>('GET', `/api/captures?runId=${await p.evaluate(() => new URLSearchParams(location.hash.split('?')[1]).get('runId'))}`)).items
      .filter((c: any) => c.review_status === 'pending');
    expect(pending.length).toBeGreaterThan(0);
    await p.locator(`[data-capture="${pending[0].id}"]`).click();
    await p.waitForSelector('main h2');
    await p.waitForSelector(list, { hidden: true });
    expect(await p.evaluate(() => location.hash)).toContain(`capture=${pending[0].id}`);
    await press('Approve');
    // Back straight away, while the approval is still being saved: the next capture must not open over the list.
    await p.goBack();
    await p.waitForSelector(list);
    await waitFor(async () => (await api<any>('GET', `/api/captures/${pending[0].id}`)).review_status === 'approved', 15_000, 'the capture was not approved');
    await new Promise((r) => setTimeout(r, 1000));
    expect(await p.$('main h2')).toBeNull();
    expect(await p.$(list)).not.toBeNull();
    await p.browserContext().close();
  }, 60_000);

  it('saves a secret variable without showing it again, and archives and restores a scenario and a project', async () => {
    const project = await api<{ id: string }>('POST', '/api/projects', { name: 'Housekeeping', settings: { environments: { demo: { baseUrl: `http://127.0.0.1:${DEMO_PORT}` } } } });
    await api('POST', `/api/projects/${project.id}/scenarios`, { name: 'Old page', scriptPath: 'old-page.mjs', viewports: ['desktop'], createTemplate: true });
    await page.goto(`${API}/#/projects?id=${project.id}`, { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'networkidle0' });

    await openTab(page, 'Sign-in & secrets');
    const secrets = 'section[aria-label="Secret variables"]';
    await page.locator(`${secrets} input[name="secretName"]`).fill('API_TOKEN');
    await page.locator(`${secrets} input[name="secretValue"]`).fill('do-not-show-this');
    await page.locator(`${secrets} form button`).click();
    await page.waitForFunction((s) => document.querySelector(`${s} li code`)?.textContent === 'API_TOKEN', { timeout: 15_000 }, secrets);
    expect(JSON.stringify(await api('GET', `/api/projects/${project.id}`))).not.toContain('do-not-show-this');

    const click = (text: string) => page.locator(`::-p-xpath(//button[normalize-space()="${text}"])`).click();
    await openTab(page, 'Settings');
    await page.locator('input[name="defaultBranch"]').fill('trunk');
    // Looking at another tab does not lose what was typed.
    await openTab(page, 'Scenarios');
    await page.waitForSelector('input[name="defaultBranch"]', { hidden: true });
    await openTab(page, 'Settings');
    expect(await page.$eval('input[name="defaultBranch"]', (el) => (el as HTMLInputElement).value)).toBe('trunk');
    await page.locator('input[name="carryOverApprovals"]').click();
    await click('Add screen size');
    const last = (label: string) => page.locator(`::-p-xpath((//input[starts-with(@aria-label, "${label}")])[last()])`);
    await last('Name of screen size').fill('laptop');
    await last('Width of').fill('1280');
    await last('Height of').fill('800');
    await page.locator('input[name="timezone"]').fill('Europe/Berlin');
    await page.locator('input[name="timeoutS"]').fill('90');
    await page.locator('input[name="colorThreshold"]').fill('0.05');
    await page.locator('input[name="includeAntialiasing"]').click();
    await click('Add variable');
    await page.locator('input[aria-label="Variable name"]').fill('FEATURE_FLAG');
    await page.locator('input[aria-label="Value of FEATURE_FLAG"]').fill('on');
    // The bar reaches the bottom of the page, so nothing shows through under it.
    expect(await page.evaluate(() => {
      const bar = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Save settings')!.parentElement!;
      document.querySelector('main h1')!.scrollIntoView();
      return Math.round(window.innerHeight - bar.getBoundingClientRect().bottom);
    })).toBe(0);
    await click('Save settings');
    await waitFor(async () => {
      const { settings } = await api('GET', `/api/projects/${project.id}`);
      return settings.defaultBranch === 'trunk' && settings.carryOverApprovals === true && 'API_TOKEN' in settings.secretEnv;
    }, 15_000, 'the branch settings were not saved');
    expect((await api('GET', `/api/projects/${project.id}`)).settings).toMatchObject({
      viewports: { desktop: { width: 1440, height: 900 }, laptop: { width: 1280, height: 800 } }, timezone: 'Europe/Berlin', scriptTimeoutMs: 90_000, stability: { frames: 3 },
      comparison: { colorThreshold: 0.05, includeAntialiasing: true, maxMismatchPct: 0 }, env: { FEATURE_FLAG: 'on' },
    });
    const shows = (text: string) => page.waitForFunction((x) => document.body.innerText.includes(x), { timeout: 15_000 }, text);
    await openTab(page, 'Scenarios');
    const menu = async (label: string, item: string) => {
      await page.locator(`button[aria-label="${label}"]`).click();
      await page.locator(`::-p-xpath(//*[@role="menu"]//button[normalize-space()="${item}"])`).click();
      await page.waitForSelector('[role="menu"]', { hidden: true });
    };
    await menu('More actions for Old page', 'Archive');
    await click('Archive scenario');
    await shows('Archived scenarios (1)');
    await menu('Project actions', 'Archive project');
    await click('Archive project');
    await shows('Archived (1)');
    expect((await api<any[]>('GET', '/api/projects')).map((p) => p.name)).not.toContain('Housekeeping');
    await page.locator('::-p-xpath(//summary[starts-with(normalize-space(), "Archived (")])').click();
    await click('Housekeeping');
    await click('Restore project');
    await shows('Archived scenarios (1)');
    expect((await api<any[]>('GET', '/api/projects')).map((p) => p.name)).toContain('Housekeeping');

    // Deleting asks for the name, and does nothing until it is typed in full.
    await menu('Project actions', 'Delete project');
    const confirm = '::-p-xpath(//*[@role="dialog"]//button[normalize-space()="Delete project"])';
    await page.locator('[role="dialog"] input').fill('House');
    expect(await page.$eval(confirm, (b) => (b as HTMLButtonElement).disabled)).toBe(true);
    await page.locator('[role="dialog"] input').fill('Housekeeping');
    await page.locator(confirm).click();
    await shows('Deleted "Housekeeping".');
    expect((await fetch(`${API}/api/projects/${project.id}`)).status).toBe(404);
  }, 60_000);

  it('renames a reference from the library and from the scenario, keeping its image', async () => {
    const project = await api<{ id: string }>('POST', '/api/projects', { name: 'Renaming', settings: { environments: { demo: { baseUrl: `http://127.0.0.1:${DEMO_PORT}` } } } });
    const added = await api<{ runId: string }>('POST', `/api/projects/${project.id}/pages`, { pages: [{ path: '/login', name: 'Sign in' }], viewports: ['desktop'], environment: 'demo' });
    const finished = (id: string) => waitFor(async () => (await api('GET', `/api/runs/${id}`)).status === 'completed', 60_000, 'the run did not finish');
    await finished(added.runId);
    const [shot] = (await api('GET', `/api/captures?runId=${added.runId}`)).items;
    await api('POST', '/api/promotions', { items: [{ captureId: shot.id, expectedRevision: 0 }] });
    const refs = () => api<any[]>('GET', `/api/references?projectId=${project.id}`);
    const [before] = await refs();
    const shows = (text: string) => page.waitForFunction((x) => document.body.innerText.includes(x), { timeout: 15_000 }, text);

    await page.goto(`${API}/#/references`, { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'networkidle0' });
    await page.locator('button[title^="Sign in · sign-in"]').click();
    await page.locator('::-p-xpath(//aside//button[normalize-space()="Rename"])').click();
    await page.locator('[role="dialog"] input').fill('login-form');
    await page.locator('::-p-xpath(//*[@role="dialog"]//button[normalize-space()="Rename"])').click();
    await shows('Renamed Sign in · sign-in to login-form.');
    expect(await refs()).toMatchObject([{ id: before.id, key: 'login-form', current_sha256: before.current_sha256 }]);

    await page.goto(`${API}/#/projects?id=${project.id}&scenario=${before.scenario_id}`, { waitUntil: 'domcontentloaded' });
    await page.locator('::-p-xpath(//*[@data-step-id][contains(., "login-form")])').click();
    // Moving through the steps with the arrow keys is read out.
    const said = () => page.$eval('section[aria-label="Steps"] [role="status"]', (el) => el.textContent!);
    const [, at, count] = /^Step (\d+) of (\d+): .*login-form/.exec(await said()) ?? [];
    await page.focus('ol[aria-label="Scenario steps"]');
    await page.keyboard.press('ArrowUp');
    await waitFor(async () => (await said()).startsWith(`Step ${Number(at) - 1} of ${count}: `), 5_000, `the arrow key was not announced: ${await said()}`);
    await page.keyboard.press('ArrowDown');
    const field = '::-p-xpath(//label[contains(., "Checkpoint key")]//input | //input[@id=//label[contains(., "Checkpoint key")]/@for])';
    await page.locator(field).fill('sign-in-page');
    await shows('They move to the new key when you save.');
    await page.keyboard.down('Control'); await page.keyboard.press('s'); await page.keyboard.up('Control');
    await shows('Renamed "login-form" to "sign-in-page"');
    expect(await refs()).toMatchObject([{ id: before.id, key: 'sign-in-page', current_revision: 1 }]);

    // The next run finds the reference under its new name.
    const next = await api<{ id: string }>('POST', `/api/projects/${project.id}/runs`, { environment: 'demo' });
    await finished(next.id);
    expect(await api('GET', `/api/runs/${next.id}/verdict`)).toMatchObject({ verdict: 'pass' });
  }, 150_000);

  it('opens a capture at its top on a phone, with nothing over the image', async () => {
    const tall = (await api<any>('GET', `/api/captures?runId=${firstRunId}`)).items.find((c: any) => c.viewport === 'mobile' && c.height > 800);
    const p = await openAt(390);
    await p.goto(`${API}/#/review?runId=${firstRunId}&capture=${tall.id}`, { waitUntil: 'networkidle0' });
    await p.waitForSelector('[data-scroller] img');
    expect(await p.$eval('[data-scroller]', (el) => [el.scrollHeight > el.clientHeight, el.scrollTop])).toEqual([true, 0]);
    expect(await p.$('[title^="Minimap"]')).toBeNull();
    await p.browserContext().close();
  }, 60_000);

  it('explains a failed page, a lost sign-in and an unreachable server instead of going blank', async () => {
    const missing = await fetch(`${API}/assets/ScenarioStudio-old.js`);
    expect(missing.status).toBe(404);
    expect((await fetch(`${API}/`)).headers.get('cache-control')).toBe('no-cache');

    const project = (await api<any[]>('GET', '/api/projects')).find((x) => x.name === 'Demo Shop');
    const scenario = (await api<any>('GET', `/api/projects/${project.id}`)).scenarios[0];
    const p = await openAt(1440);
    let answer: 'chunk' | 'signed-out' | 'proxy' | 'offline' | null = 'chunk';
    await p.setRequestInterception(true);
    p.on('request', (r) => {
      const isApi = r.url().includes('/api/');
      if (answer === 'chunk' && /ScenarioStudio.*\.js/.test(r.url())) void r.respond({ status: 404, body: '' });
      else if (answer === 'signed-out' && isApi) void r.respond({ status: 401, contentType: 'application/json', body: '{"error":"unauthorized"}' });
      else if (answer === 'proxy' && isApi) void r.respond({ status: 502, contentType: 'text/html', body: '<html>Bad gateway</html>' });
      else if (answer === 'offline' && isApi) void r.abort();
      else void r.continue();
    });
    const shows = (text: string) => p.waitForFunction((x) => document.body.innerText.includes(x), { timeout: 15_000 }, text);
    await p.goto(`${API}/#/projects?id=${project.id}&scenario=${scenario.id}`);
    await shows('This page could not be loaded');
    answer = null;
    await p.locator('::-p-xpath(//button[normalize-space()="Reload"])').click();
    await p.waitForSelector('[role="tab"], [aria-label="Close"], .monaco-editor');

    await p.goto(`${API}/#/runs`);
    await shows('Demo Shop');
    for (const [how, text] of [['signed-out', 'Your sign-in has ended'], ['proxy', 'the server answered with an error (HTTP 502)'], ['offline', 'the server cannot be reached']] as const) {
      answer = how;
      await shows(text);
    }
    await p.browserContext().close();
  }, 90_000);

  // Last, because it turns sign-in on for the server all tests share.
  it('keeps the browser signed in when the first token is created, and asks others to sign in', async () => {
    const p = await openAt(1440);
    await p.goto(`${API}/#/admin`, { waitUntil: 'networkidle0' });
    const shows = (text: string) => p.waitForFunction((x) => document.body.innerText.includes(x), { timeout: 15_000 }, text);
    await shows('No tokens yet');
    await p.locator('input[placeholder="ci-storefront"]').fill('boss');
    await p.locator('::-p-xpath(//button[normalize-space()="Create token"])').click();
    await shows('Copy it now');
    await p.waitForSelector('table');
    expect(await p.evaluate(() => document.body.innerText)).not.toMatch(/No tokens yet|sign-in has ended/);
    const token = await p.$eval('code.select-all', (el) => el.textContent!);

    const other = await openAt(1440);
    await other.goto(`${API}/#/runs`, { waitUntil: 'networkidle0' });
    const field = 'input[placeholder^="vrt_"]';
    await other.locator(field).fill('vrt_not-the-right-token');
    await other.keyboard.press('Enter');
    await other.waitForFunction(() => /token is invalid/.test(document.body.innerText));
    await other.locator(field).fill(token);
    await other.keyboard.press('Enter');
    await other.waitForSelector('section[aria-label="Runs"]');
    await Promise.all([p, other].map((x) => x.browserContext().close()));
  }, 60_000);

  it('had no uncaught page errors', () => {
    expect((globalThis as any).__uiConsoleErrors).toEqual([]);
  });
});
