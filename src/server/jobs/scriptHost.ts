// Entry point of the process that runs ONE scenario for ONE viewport, started by executor.ts and thrown away after.
// A script that crashes, loops forever or exhausts memory therefore takes down only itself.
import { readFile, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser, Page } from 'puppeteer';
import type { TraceEvent } from '../../shared/explanation.js';
import { compareImages } from '../compare/compare.js';
import {
  applyMasks, applyStabilizingStyles, configurePage, launchBrowser, paintMasks, takeScreenshot, waitForReady,
  type CaptureOptions, type MaskRect,
} from '../capture/engine.js';
import { signInWithProfile } from '../capture/login.js';
import { takeSnapshot } from '../capture/snapshot.js';
import { captureStable } from '../capture/stability.js';
import { markLines, markSteps } from '../scripts/builder.js';
import { errorOf, InfraError, kindOf, ScriptError, type Diagnostics, type FromHost, type Rpc, type ScenarioJob, type ToHost } from './protocol.js';

const diagnostics: Diagnostics = { consoleErrors: [], failedRequests: [], pageErrors: [], logs: [] };
const timings: Record<string, number> = {};
const MAX_NOTES = 500;
const note = (list: string[], text: string) => { if (list.length < MAX_NOTES) list.push(text.slice(0, 4000)); };

const events: TraceEvent[] = diagnostics.events = [];
let scriptStarted = Date.now();
/** Adds to the timeline. A noisy page may not push out what matters most, so some room is kept for the script itself. */
function trace(kind: TraceEvent['kind'], text: string): void {
  const own = kind === 'step' || kind === 'navigate' || kind === 'checkpoint';
  if (events.length < (own ? 600 : 400)) events.push({ at: Date.now() - scriptStarted, kind, text: text.slice(0, 1000) });
}
let currentStep: string | undefined;
const STEP_MARKER = '__vrStep';
(globalThis as Record<string, unknown>)[STEP_MARKER] = (step: string) => { currentStep = step; trace('step', step); };

let browser: Browser | undefined;
let openPage: Page | undefined;
/** Masks added by the script (actions.mask). They apply to every later checkpoint. */
const scriptMasks: string[] = [];
let finished = false;

const send = (m: FromHost) => new Promise<void>((resolve) => {
  if (!process.connected) return resolve();
  process.send!(m, undefined, undefined, () => resolve());
});

const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
let nextId = 1;
function call<K extends keyof Rpc>(method: K, args: Rpc[K]['args']): Promise<Rpc[K]['result']> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    void send({ type: 'request', id, method, args });
  });
}

/** What the page looked like when the script failed, with the script's masks. Undefined when it cannot be captured in time. */
async function lastLook(): Promise<Buffer | undefined> {
  const page = openPage;
  if (!page || page.isClosed() || !browser?.connected || page.url() === 'about:blank') return undefined;
  const shot = (async () => {
    await paintMasks(page, scriptMasks);
    return Buffer.from(await page.screenshot({ type: 'png' }));
  })();
  return Promise.race([shot.catch(() => undefined), new Promise<undefined>((r) => setTimeout(() => r(undefined), 3000))]);
}

/** Closes the browser, reports the outcome once, and ends the process. */
async function finish(err?: unknown): Promise<void> {
  if (finished) return;
  finished = true;
  diagnostics.stepTimings = timings;
  let screenshot: Buffer | undefined;
  if (err instanceof ScriptError) {
    if (currentStep) diagnostics.failedAt = { ...diagnostics.failedAt, step: currentStep };
    trace('error', err.message);
    await send({ type: 'failing', message: err.message });
    screenshot = await lastLook();
  }
  const b = browser;
  if (b) {
    const closed = await Promise.race([b.close().then(() => true, () => false), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
    if (!closed) b.process()?.kill('SIGKILL');
  }
  await send({
    type: 'done', diagnostics, ...(screenshot ? { screenshot } : {}),
    ...(err === undefined ? {} : { error: { kind: kindOf(err), message: err instanceof Error ? err.message : String(err) } }),
  });
  process.exit(0);
}

// An error nobody awaited (a timer callback, a forgotten promise) is still a failure of the script.
const onStray = (err: unknown) => void finish(new ScriptError(`unhandled error in the script: ${err instanceof Error ? err.message : String(err)}`));
process.on('uncaughtException', onStray);
process.on('unhandledRejection', onStray);
// The server is gone: nobody is left to report to.
process.on('disconnect', () => { browser?.process()?.kill('SIGKILL'); process.exit(1); });
process.on('message', (m: ToHost) => {
  if (m.type === 'start') { void run(m.job).then(() => finish(), finish); return; }
  const w = waiting.get(m.id);
  waiting.delete(m.id);
  if (m.ok) w?.resolve(m.value); else w?.reject(errorOf(m.kind, m.message));
});

let scriptLines: string[] = [];
/**
 * Loads the script. In one written by the visual builder, the comment above each step also reports that the step begins.
 * The file on disk and its line numbers stay as they are.
 */
async function loadScript(file: string): Promise<{ default?: { run?: unknown } }> {
  const source = await readFile(file, 'utf8');
  scriptLines = source.split('\n');
  const marked = markSteps(source, STEP_MARKER);
  const url = pathToFileURL(file).href;
  // Older Node 22 releases cannot replace a source while loading; there the timeline has no steps.
  if (marked === null || typeof registerHooks !== 'function') return import(url);
  const marker = `${url}?steps`;
  const hooks = registerHooks({
    load: (u, context, next) => (u === marker ? { format: 'module', source: marked, shortCircuit: true } : next(u, context)),
  });
  try { return await import(marker); } finally { hooks.deregister(); }
}

/** Set while the start script runs. */
let starting = false;
/** Runs the project's start script in the scenario's page. It shares everything with the scenario except taking captures. */
async function runStart(start: NonNullable<ScenarioJob['start']>, context: ReturnType<typeof scriptContext>): Promise<void> {
  starting = true;
  const file = path.join(os.tmpdir(), 'start.mjs');
  try {
    await writeFile(file, markLines(start.source, STEP_MARKER, 'start '));
    const { default: run } = await import(pathToFileURL(file).href) as { default: (c: unknown) => Promise<void> };
    await run({ ...context, capture: async () => { throw new ScriptError('a start script cannot take captures; take them in the scenario'); } });
  } catch (err) {
    locate(err, file, start.source.split('\n'));
    throw err;
  }
  starting = false;
  currentStep = undefined;
}

/** Where in the script an error came from. */
function locate(err: unknown, file: string, lines = scriptLines): void {
  const at = (err as Error | undefined)?.stack?.split('\n').find((l) => l.includes(pathToFileURL(file).href) || l.includes(file));
  const line = Number(/:(\d+):\d+\)?$/.exec(at ?? '')?.[1]);
  if (line) diagnostics.failedAt = { line, source: lines[line - 1]?.trim().slice(0, 300) };
}

async function run(job: ScenarioJob): Promise<void> {
  let mod: { default?: { run?: unknown } };
  try {
    mod = await loadScript(job.scriptFile);
  } catch (err) {
    throw new ScriptError(`script failed to load: ${(err as Error).message}`);
  }
  const scenario = mod.default as { run?: (ctx: unknown) => Promise<void> } | undefined;
  if (typeof scenario?.run !== 'function') throw new ScriptError('script must default-export defineScenario({ ..., run }) ');

  browser = await launchBrowser({ chromiumPath: job.chromiumPath }, { pipe: true });
  const crashed = new Promise<never>((_, reject) => {
    browser!.on('disconnected', () => { if (!finished) reject(new InfraError('browser crashed or disconnected')); });
  });
  crashed.catch(() => undefined);
  diagnostics.browserVersion = await browser.version();
  await send({ type: 'browser', pid: browser.process()?.pid, version: diagnostics.browserVersion });

  const context = await browser.createBrowserContext();
  const page = openPage = await context.newPage();
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    note(diagnostics.consoleErrors, msg.text());
    trace('console', msg.text());
  });
  page.on('pageerror', (err) => { note(diagnostics.pageErrors, String(err)); trace('error', String(err)); });
  page.on('framenavigated', (frame) => { if (frame === page.mainFrame()) trace('navigate', frame.url()); });
  page.on('response', (res) => {
    const req = res.request();
    if (res.status() < 400) return;
    trace('request', `${req.method()} ${req.url()} ${res.status()}`);
    if (!req.isNavigationRequest() || req.frame() !== page.mainFrame()) {
      note(diagnostics.failedRequests, `${req.method()} ${req.url()} ${res.status()}`);
      return;
    }
    note(diagnostics.pageHttpErrors ??= [], `${res.status()} ${res.url().replace(/[?#].*$/, '')}`);
  });
  page.on('requestfailed', (req) => {
    const text = `${req.method()} ${req.url()} ${req.failure()?.errorText ?? ''}`;
    note(diagnostics.failedRequests, text);
    trace('request', text);
  });
  try {
    await configurePage(page, job.setup);
  } catch (err) {
    throw new ScriptError((err as Error).message);
  }

  await send({ type: 'running' });
  scriptStarted = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ScriptError(`scenario exceeded ${job.timeoutMs} ms`)), job.timeoutMs);
  });
  const script = Promise.resolve().then(async () => {
    const context = scriptContext(page, job);
    if (job.start) await runStart(job.start, context);
    await scenario.run!(context);
  });
  // The losers of the race must not surface as unhandled rejections later.
  script.catch(() => undefined);
  try {
    await Promise.race([script, timeout, crashed]);
  } catch (err) {
    const before = starting && job.start ? `start script "${job.start.group}": ` : '';
    if (!before) locate(err, job.scriptFile);
    if (err instanceof InfraError) throw err;
    if (err instanceof ScriptError) throw before ? new ScriptError(before + err.message) : err;
    // A dead browser also fails the script's pending call, sometimes just before the disconnect is noticed.
    await new Promise((r) => setTimeout(r, 50));
    if (!browser.connected) throw new InfraError('browser crashed or disconnected');
    throw new ScriptError(before + (err instanceof Error ? err.message : String(err)));
  } finally {
    clearTimeout(timer);
  }
}

/** The object a scenario's run() receives. See sdk/index.d.ts. */
function scriptContext(page: Page, job: ScenarioJob) {
  // Network mocks registered by the script. Interception is enabled on first use.
  const mocks: { urlIncludes: string; status: number; contentType: string; body: string }[] = [];
  let interceptionOn = false;
  return {
    page,
    env: job.env,
    baseUrl: job.baseUrl,
    viewport: { ...job.setup.viewport },
    log: (m: unknown) => { note(diagnostics.logs, String(m)); trace('log', String(m)); },
    actions: {
      waitForReady: (o?: { waitFor?: string[]; timeoutMs?: number }) => waitForReady(page, o),
      mask: async (sels: string[]) => {
        scriptMasks.push(...sels);
        return applyMasks(page, [...scriptMasks]);
      },
      mockResponse: async (m: { urlIncludes: string; status: number; contentType: string; body: string }) => {
        mocks.push(m);
        if (interceptionOn) return;
        interceptionOn = true;
        await page.setRequestInterception(true);
        page.on('request', (req) => {
          const hit = mocks.find((x) => req.url().includes(x.urlIncludes));
          if (hit) req.respond({ status: hit.status, contentType: hit.contentType, body: hit.body }).catch(() => undefined);
          else req.continue().catch(() => undefined);
        });
      },
      login: async (name: string) => {
        const profile = job.authProfiles[name];
        if (!profile) throw new ScriptError(`auth profile "${name}" is not defined for this project`);
        await signInWithProfile(page, profile, await call('credential', name), job.baseUrl);
        // Never log the password or the typed values.
        note(diagnostics.logs, `signed in with profile "${name}"`);
      },
    },
    capture: async (key: string, opts: CaptureOptions = {}) => {
      const started = Date.now();
      await checkpoint(page, job, key, opts, [...scriptMasks, ...(opts.mask ?? [])], started);
      timings[key] = Date.now() - started;
      trace('checkpoint', `${key} captured in ${timings[key]} ms`);
    },
  };
}

/** One named checkpoint: stabilise, compare with the reference the server provides, hand the result over. */
async function checkpoint(page: Page, job: ScenarioJob, key: string, opts: CaptureOptions, masks: string[], started: number): Promise<void> {
  await assertPageOpen(page, key);
  let maskRects: MaskRect[] = [];
  const { frame, ...report } = await captureStable(
    async () => {
      await waitForReady(page, { waitFor: opts.waitFor, timeoutMs: opts.timeoutMs });
      await applyStabilizingStyles(page);
      const painted = await paintMasks(page, masks);
      maskRects = opts.element ? await toElementRelative(page, opts.element, painted) : painted;
    },
    () => takeScreenshot(page, opts),
    job.policy,
  );
  // The page may have navigated away while it was being captured.
  await assertPageOpen(page, key);
  const look = () => takeSnapshot(page, { element: opts.element, fullPage: opts.fullPage, masks });
  const snapshot = await look();
  let later: typeof snapshot = null;
  if (!report.stable && snapshot) {
    // Long enough for a clock that shows seconds.
    await new Promise((r) => setTimeout(r, 1100));
    later = await look();
  }
  const reference = await call('reference', key);
  const ignoreRegions = [...(opts.ignoreRegions ?? []), ...reference.ignoreRegions];
  const comparison = report.stable && reference.image
    ? await compareImages(frame, reference.image, {
      colorThreshold: reference.comparison.colorThreshold,
      includeAntialiasing: reference.comparison.includeAntialiasing,
      diffColor: reference.comparison.diffColor,
      ignoreRegions,
    })
    : null;
  // Rectangles are in image coordinates: page coordinates for full-page captures, element-relative for element captures.
  await call('record', { token: reference.token, frame, report, comparison, ignoreRegions, maskSelectors: masks, maskRects, durationMs: Date.now() - started, snapshot, later });
}

/**
 * Refuses to capture an empty tab or the browser's own error page. Either would be a stable image that, once
 * approved, passes forever without checking anything. A page a script builds with setContent is allowed.
 */
async function assertPageOpen(page: Page, key: string): Promise<void> {
  // Ask the document itself: right after a failed navigation page.url() still gives the previous address.
  const { url, empty } = await page.evaluate(() => ({
    url: location.href, empty: !document.body || (document.body.children.length === 0 && !document.body.innerText.trim()),
  }));
  if (url.startsWith('chrome-error:')) {
    throw new ScriptError(`cannot capture "${key}": the page did not load. Check the address and that the site is running.`);
  }
  if (url === 'about:blank' && empty) throw new ScriptError(`cannot capture "${key}": no page is open. Add a "Navigate to URL" step before it.`);
}

/**
 * Element captures are clipped to the element's box, so masks are re-expressed relative to that box and
 * clipped to it. Document coordinates do not change when the element is scrolled into view, so the offset
 * is stable. Masks outside the element are dropped; they are not in the image.
 */
async function toElementRelative(page: Page, selector: string, rects: MaskRect[]): Promise<MaskRect[]> {
  const origin = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + window.scrollX, y: r.top + window.scrollY, width: r.width, height: r.height };
  }, selector);
  if (!origin) return [];
  const out: MaskRect[] = [];
  for (const m of rects) {
    const x0 = Math.max(0, m.x - origin.x), y0 = Math.max(0, m.y - origin.y);
    const x1 = Math.min(origin.width, m.x + m.width - origin.x), y1 = Math.min(origin.height, m.y + m.height - origin.y);
    if (x1 <= x0 || y1 <= y0) continue;
    out.push({ selector: m.selector, x: Math.round(x0), y: Math.round(y0), width: Math.round(x1 - x0), height: Math.round(y1 - y0) });
  }
  return out;
}
