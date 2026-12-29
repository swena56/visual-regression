// Entry point of the process that runs ONE scenario for ONE viewport, started by executor.ts and thrown away after.
// A script that crashes, loops forever or exhausts memory therefore takes down only itself.
import { readFile, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser, Page } from 'puppeteer';
import sharp from 'sharp';
import type { NetworkEntry, TraceEvent } from '../../shared/explanation.js';
import type { Phase } from '../../shared/execution.js';
import { strictRow } from '../../shared/table.js';
import type { CaptureEnvironment } from '../capture/environment.js';
import { compareImages } from '../compare/compare.js';
import {
  ignoreCertificateErrors, applyMasks, applyStabilizingStyles, configurePage, launchBrowser, layoutShifts, networkPolicyArgs, onImage, paintMasks, proxyArgs, takeScreenshot, waitForReady, watchLayout,
  type CaptureOptions, type MaskRect, type Readiness, type ReadinessReport,
} from '../capture/engine.js';
import { signedOut, signInWithProfile } from '../capture/login.js';
import { takeSnapshot } from '../capture/snapshot.js';
import { captureStable } from '../capture/stability.js';
import { markLines, markSteps } from '../scripts/builder.js';
import { installedFonts } from '../capture/fonts.js';
import { readDom } from '../capture/dom.js';
import { hostAllowed } from '../services/executionPolicy.js';
import { startForwarding } from './netForward.js';
import { PROXY_PORT } from './netProxy.js';
import { errorOf, InfraError, kindOf, ScriptError, TimeoutError, type Diagnostics, type FromHost, type Rpc, type ScenarioJob, type StartTimes, type ToHost, IDLE_EXIT } from './protocol.js';

const network: NetworkEntry[] = [];
const consoleLog: NonNullable<Diagnostics['console']> = [];
const diagnostics: Diagnostics = { consoleErrors: [], failedRequests: [], pageErrors: [], logs: [], console: consoleLog, network };
const timings: Record<string, number> = {};
const MAX_NOTES = 500;
const note = (list: string[], text: string) => { if (list.length < MAX_NOTES) list.push(clean(text).slice(0, 4000)); };

const events: TraceEvent[] = diagnostics.events = [];
let scriptStarted = Date.now();
/** Adds to the timeline. A noisy page may not push out what matters most, so some room is kept for the script itself. */
function trace(kind: TraceEvent['kind'], text: string): void {
  const own = kind === 'step' || kind === 'navigate' || kind === 'checkpoint';
  if (events.length >= (own ? 600 : 400)) return;
  const entry = { at: since(), kind, text: clean(text).slice(0, 1000) };
  events.push(entry);
  void send({ type: 'event', kind, text: entry.text });
}
const since = () => Date.now() - scriptStarted;

/** The project's own patterns for what must not be recorded. They run here, so a slow pattern costs this scenario only. */
let patterns: RegExp[] = [];
const clean = (text: string) => patterns.reduce((t, p) => t.replace(p, '[redacted]'), text);
/** The same for everything in an object. */
const cleanAll = <T>(value: T): T => {
  if (!patterns.length || value === null || value === undefined) return value;
  if (typeof value === 'string') return clean(value) as T;
  if (Array.isArray(value)) return value.map(cleanAll) as T;
  if (typeof value === 'object' && !Buffer.isBuffer(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanAll(v)])) as T;
  return value;
};
const enter = (phase: Phase) => void send({ type: 'phase', phase });
let currentStep: string | undefined;
const STEP_MARKER = '__vrStep';
const beginStep = async (step: string) => { currentStep = step; trace('step', step); await stepShot(step); };
(globalThis as Record<string, unknown>)[STEP_MARKER] = beginStep;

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

let shotsWanted = false;
/** Fields that show what they hold. Covered in the image, not in the page, so taking it changes nothing the script can see. */
const PRIVATE_FIELDS = ['input[type=password]', 'input[autocomplete^=cc-]', 'input[autocomplete=one-time-code]'];
/** The page before a step. Best effort and short: it may never decide how a scenario ends. */
async function stepShot(name: string): Promise<void> {
  const page = openPage;
  if (!shotsWanted || !page || page.isClosed() || page.url() === 'about:blank') return;
  const at = since();
  const work = (async () => {
    const hide = await page.evaluate((sels) => sels.flatMap((s) => { try { return Array.from(document.querySelectorAll(s)); } catch { return []; } })
      .map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0).map((r) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom })), [...scriptMasks, ...PRIVATE_FIELDS]);
    const shot = Buffer.from(await page.screenshot({ type: 'jpeg', quality: 60, captureBeyondViewport: false, optimizeForSpeed: true }));
    const boxes = hide.length ? await cover(shot, hide) : shot;
    await send({ type: 'shot', name: clean(name), at, image: boxes });
  })();
  await Promise.race([work.catch(() => undefined), new Promise((r) => setTimeout(r, 1500))]);
}
async function cover(image: Buffer, areas: { left: number; top: number; right: number; bottom: number }[]): Promise<Buffer> {
  const { width = 0, height = 0 } = await sharp(image).metadata();
  const input = areas.map((a) => ({ left: Math.max(0, Math.floor(a.left)), top: Math.max(0, Math.floor(a.top)), right: Math.min(width, Math.ceil(a.right)), bottom: Math.min(height, Math.ceil(a.bottom)) }))
    .filter((a) => a.right > a.left && a.bottom > a.top)
    .map((a) => ({ left: a.left, top: a.top, input: { create: { width: a.right - a.left, height: a.bottom - a.top, channels: 3 as const, background: '#ff00ff' } } }));
  return sharp(image).composite(input).jpeg({ quality: 60 }).toBuffer();
}

/** Closes the browser, reports the outcome once, and ends the process. */
async function finish(err?: unknown): Promise<void> {
  if (finished) return;
  finished = true;
  diagnostics.stepTimings = timings;
  let screenshot: Buffer | undefined;
  let dom: string | null = null;
  if (err instanceof ScriptError) {
    if (currentStep) diagnostics.failedAt = { ...diagnostics.failedAt, step: currentStep };
    trace('error', err.message);
    await send({ type: 'failing', kind: kindOf(err), message: clean(err.message) });
    screenshot = await lastLook();
    if (openPage && screenshot) dom = await readDom(openPage, scriptMasks);
  }
  const b = browser;
  if (b) {
    const closed = await Promise.race([b.close().then(() => true, () => false), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
    if (!closed) b.process()?.kill('SIGKILL');
  }
  await send({
    type: 'done', diagnostics: cleanAll(diagnostics), ...(screenshot ? { screenshot } : {}), ...(dom ? { dom: clean(dom) } : {}),
    ...(err === undefined ? {} : { error: { kind: kindOf(err), message: clean(err instanceof Error ? err.message : String(err)) } }),
  });
  process.exit(0);
}

// An error nobody awaited (a timer callback, a forgotten promise) is still a failure of the script.
const onStray = (err: unknown) => void finish(new ScriptError(`unhandled error in the script: ${err instanceof Error ? err.message : String(err)}`));
process.on('uncaughtException', onStray);
process.on('unhandledRejection', onStray);
// The server is gone: nobody is left to report to.
process.on('disconnect', () => { browser?.process()?.kill('SIGKILL'); process.exit(1); });
/** Opens the browser. Before the scenario is known when the process was started in advance, otherwise for it. */
let opening: Promise<Browser> | undefined;
const socket = process.env.VR_NET_SOCKET;
function openBrowser(chromiumPath: string | undefined, args: string[]): Promise<Browser> {
  return opening ??= (async () => {
    if (socket) await startForwarding(socket);
    const b = browser = await launchBrowser({ chromiumPath }, { pipe: true, args: socket ? proxyArgs(PROXY_PORT) : args });
    await send({ type: 'browser', pid: b.process()?.pid, version: await b.version() });
    return b;
  })();
}
/** Whether a scenario came. */
let started = false;
const startTimes: StartTimes = {};
let lap = 0;
/** The time since the last call belongs to this part of the start. */
const spentOn = (part: keyof StartTimes) => { startTimes[part] = Date.now() - lap; lap = Date.now(); };
process.on('message', (m: ToHost) => {
  if (m.type === 'prepare') {
    openBrowser(m.chromiumPath, []).then((b) => b.on('disconnected', () => { if (!started) process.exit(IDLE_EXIT); }), () => { if (!started) process.exit(IDLE_EXIT); });
    return;
  }
  if (m.type === 'start') { started = true; startTimes.process = Date.now() - m.at; lap = Date.now(); void run(m.job).then(() => finish(), finish); return; }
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
  patterns = job.redact.map((p) => new RegExp(p, 'g'));
  shotsWanted = job.stepScreenshots;
  let mod: { default?: { run?: unknown } };
  try {
    mod = await loadScript(job.scriptFile);
  } catch (err) {
    throw new ScriptError(`script failed to load: ${(err as Error).message}`);
  }
  const scenario = mod.default as { run?: (ctx: unknown) => Promise<void> } | undefined;
  if (typeof scenario?.run !== 'function') throw new ScriptError('script must default-export defineScenario({ ..., run }) ');
  spentOn('script');

  try {
    browser = await openBrowser(job.chromiumPath, job.allowedHosts ? networkPolicyArgs(job.allowedHosts) : []);
  } catch (err) {
    throw new InfraError(`the browser could not be started: ${(err as Error).message}`);
  }
  if (!browser.connected) throw new InfraError('browser crashed or disconnected');
  const crashed = new Promise<never>((_, reject) => {
    browser!.on('disconnected', () => { if (!finished) reject(new InfraError('browser crashed or disconnected')); });
  });
  crashed.catch(() => undefined);
  diagnostics.browserVersion = await browser.version();
  await send({ type: 'browser', pid: browser.process()?.pid, version: diagnostics.browserVersion });
  spentOn('browser');

  if (job.ignoreCertificateErrors) await ignoreCertificateErrors(browser);
  const context = await browser.createBrowserContext();
  const page = openPage = await context.newPage();
  if (job.allowedHosts) diagnostics.networkLimit = job.network === 'proxied' ? 'everything' : 'browser';
  const reasonOf = (text: string, url: string) => (job.allowedHosts && URL.canParse(url) && !hostAllowed(new URL(url).hostname, job.allowedHosts) ? `${text} (blocked by the project's network policy)` : text);
  const requests = new Map<object, NetworkEntry>();
  page.on('request', (req) => {
    if (network.length >= 500 || req.url().startsWith('data:')) return;
    const entry: NetworkEntry = { at: since(), method: req.method(), url: clean(req.url()).slice(0, 1000), type: req.resourceType(), status: null, ms: null };
    requests.set(req, entry);
    network.push(entry);
  });
  page.on('requestfinished', (req) => { const e = requests.get(req); if (e) { e.ms = since() - e.at; e.status = req.response()?.status() ?? null; } });
  page.on('console', (msg) => {
    if (consoleLog.length < MAX_NOTES) {
      const at = msg.location();
      consoleLog.push({ at: since(), type: msg.type(), text: clean(msg.text()).slice(0, 4000), ...(at.url ? { source: `${clean(at.url).slice(0, 300)}${at.lineNumber !== undefined ? `:${at.lineNumber + 1}` : ''}` } : {}) });
    }
    if (msg.type() !== 'error') return;
    note(diagnostics.consoleErrors, msg.text());
    trace('console', msg.text());
  });
  page.on('pageerror', (err) => { note(diagnostics.pageErrors, (err as Error)?.stack ?? String(err)); trace('error', String(err)); });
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
    const why = reasonOf(req.failure()?.errorText ?? '', req.url());
    const e = requests.get(req);
    if (e) { e.ms = since() - e.at; e.error = why; }
    const text = `${req.method()} ${req.url()} ${why}`;
    note(diagnostics.failedRequests, text);
    trace('request', text);
  });
  try {
    await configurePage(page, job.setup);
  } catch (err) {
    throw new ScriptError((err as Error).message);
  }
  diagnostics.environment = await environmentOf(page, job, diagnostics.browserVersion);
  spentOn('page');
  if (job.testData) { await resetTestData(job.testData, job.ignoreCertificateErrors); spentOn('testData'); }

  await send({ type: 'running', start: startTimes });
  scriptStarted = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`scenario exceeded ${job.timeoutMs} ms`)), job.timeoutMs);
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
    const message = err instanceof Error ? err.message : String(err);
    throw new ScriptError(before + reasonOf(message, / at (https?:\/\/\S+)/.exec(message)?.[1] ?? ''));
  } finally {
    clearTimeout(timer);
  }
}

/** What the browser really uses, asked for rather than assumed: a size that did not take effect would change every image. */
async function environmentOf(page: Page, job: ScenarioJob, version: string): Promise<CaptureEnvironment> {
  const { viewport, timezone, locale, frozenTime, randomSeed } = job.setup;
  const wanted = { width: viewport.width, height: viewport.height, pixelRatio: viewport.pixelRatio ?? 1, colorScheme: viewport.colorScheme ?? 'light' };
  const real = await page.evaluate(() => ({
    width: window.innerWidth, height: window.innerHeight, pixelRatio: window.devicePixelRatio, colorScheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' as const : 'light' as const,
  }));
  const inWords = (e: typeof real) => `${e.width}×${e.height} with pixel ratio ${e.pixelRatio} in ${e.colorScheme} colours`;
  // The browser may keep a ratio such as 1.1 with less precision.
  if (real.width !== wanted.width || real.height !== wanted.height || Math.abs(real.pixelRatio - wanted.pixelRatio) > 0.001 || real.colorScheme !== wanted.colorScheme) {
    throw new InfraError(`the browser opened at ${inWords(real)} instead of ${inWords(wanted)}`);
  }
  return { browser: version, platform: `${process.platform}-${process.arch}`, fonts: await installedFonts(), ...wanted, timezone, locale, frozenTime: frozenTime ?? null, randomSeed: randomSeed ?? null };
}

async function resetTestData({ url, method, headers }: NonNullable<ScenarioJob['testData']>, anyCertificate: boolean): Promise<void> {
  let res: Response;
  // fetch has no option for this. Node reads the variable at each new connection. This one is closed afterwards, or the
  // script's own requests, which do check, would go through it.
  if (anyCertificate) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  try {
    res = await fetch(url, { method, headers: anyCertificate ? { ...headers, Connection: 'close' } : headers, signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new ScriptError(`the test data could not be reset: ${((err as Error).cause as Error | undefined)?.message ?? (err as Error).message}`);
  } finally {
    if (anyCertificate) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  }
  await res.body?.cancel();
  if (!res.ok) throw new ScriptError(`the test data could not be reset: ${method} ${url.replace(/[?#].*$/, '')} answered ${res.status}`);
}

/** The project's conditions, then those of this call. */
const readinessOf = (job: ScenarioJob, o: Readiness = {}): Readiness => ({
  waitFor: [...(job.readiness.waitFor ?? []), ...(o.waitFor ?? [])],
  waitForHidden: [...(job.readiness.waitForHidden ?? []), ...(o.waitForHidden ?? [])],
  waitForExpression: [job.readiness.waitForExpression, o.waitForExpression].filter(Boolean).map((e) => `(${e})`).join(' && ') || undefined,
  networkIdleMs: o.networkIdleMs ?? job.readiness.networkIdleMs,
  timeoutMs: o.timeoutMs ?? job.readiness.timeoutMs,
});

/** The object a scenario's run() receives. See sdk/index.d.ts. */
function scriptContext(page: Page, job: ScenarioJob) {
  // Network mocks registered by the script. Interception is enabled on first use.
  const mocks: { urlIncludes: string; status: number; contentType: string; body: string }[] = [];
  let interceptionOn = false;
  return {
    page,
    env: job.env,
    row: strictRow(job.row),
    baseUrl: job.baseUrl,
    viewport: { ...job.setup.viewport },
    log: (m: unknown) => { note(diagnostics.logs, String(m)); trace('log', String(m)); },
    actions: {
      waitForReady: async (o?: Readiness) => { await waitForReady(page, readinessOf(job, o)); },
      step: (name: string) => beginStep(String(name).slice(0, 200)),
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
        signedInWith = name;
        // Never log the password or the typed values.
        note(diagnostics.logs, `signed in with profile "${name}"`);
      },
    },
    capture: async (key: string, opts: CaptureOptions = {}) => {
      const started = Date.now();
      try {
        await checkpoint(page, job, key, opts, [...scriptMasks, ...(opts.mask ?? [])], started);
      } finally { enter('executing'); }
      timings[key] = Date.now() - started;
      trace('checkpoint', `${key} captured in ${timings[key]} ms`);
    },
  };
}

/** The sign-in profile the scenario used last. */
let signedInWith: string | undefined;

/** One named checkpoint: stabilise, compare with the reference the server provides, hand the result over. */
async function checkpoint(page: Page, job: ScenarioJob, key: string, opts: CaptureOptions, masks: string[], started: number): Promise<void> {
  await assertPageOpen(page, key);
  const { pixelRatio = 1 } = job.setup.viewport;
  let maskRects: MaskRect[] = [];
  let readiness: ReadinessReport = { fontsFailed: [], ms: 0 };
  enter('stabilizing');
  const { frame, ...report } = await captureStable(
    async (attempt) => {
      if (attempt > 1) trace('log', `"${key}" did not settle; attempt ${attempt} of ${job.policy.maxAttempts}`);
      readiness = await waitForReady(page, readinessOf(job, opts));
      await applyStabilizingStyles(page);
      const painted = await paintMasks(page, masks);
      maskRects = onImage(opts.element ? await toElementRelative(page, opts.element, painted) : painted, pixelRatio);
      await watchLayout(page);
    },
    () => takeScreenshot(page, opts),
    job.policy,
  );
  // The page may have navigated away while it was being captured.
  await assertPageOpen(page, key);
  // A login page is a stable image too. Approved once, it would pass for as long as the sign-in stays broken.
  if (signedInWith && await signedOut(page, job.authProfiles[signedInWith])) {
    throw new ScriptError(`cannot capture "${key}": signed out. The scenario signed in with "${signedInWith}", but the page asks to sign in`);
  }
  const look = () => takeSnapshot(page, { element: opts.element, fullPage: opts.fullPage, masks, pixelRatio });
  const snapshot = await look();
  let later: typeof snapshot = null;
  const shifts = report.stable ? [] : await layoutShifts(page);
  const dom = report.stable ? null : await readDom(page, masks);
  if (!report.stable && snapshot) {
    // Long enough for a clock that shows seconds.
    await new Promise((r) => setTimeout(r, 1100));
    later = await look();
  }
  enter('comparing');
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
  // Rectangles are in pixels of the image, which starts at the top of the page, or at the element for an element capture.
  await call('record', { token: reference.token, frame, report, comparison, ignoreRegions, maskSelectors: masks, maskRects, durationMs: Date.now() - started, snapshot: cleanAll(snapshot), later: cleanAll(later),
    environment: diagnostics.environment!, readiness, shifts: cleanAll(shifts), dom: dom && clean(dom) });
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
    out.push({ selector: m.selector, x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
  }
  return out;
}
