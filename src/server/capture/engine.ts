import puppeteer, { type Browser, type ElementHandle, type Page } from 'puppeteer';
import type { Config } from '../config.js';
import type { Rect } from '../compare/compare.js';

export interface Viewport {
  name: string;
  width: number;
  height: number;
  /** What the page is told the person prefers. Light when left out. */
  colorScheme?: ColorScheme;
  /** Used in place of the project's. */
  locale?: string;
  /** Pixels of the image per pixel of the page, 1 when left out. */
  pixelRatio?: number;
}
export type ColorScheme = 'light' | 'dark';

export interface PageSetup {
  viewport: Viewport;
  timezone: string;
  locale: string;
  /** Freeze Date.now() and new Date() at this ISO instant. */
  frozenTime?: string;
  /** Seed for Math.random so randomized content renders identically. */
  randomSeed?: number;
  /** Also derive crypto.randomUUID and getRandomValues from the seed. */
  seedCrypto?: boolean;
}

/** When the application is ready to be captured, on top of a loaded document, fonts and images. */
export interface Readiness {
  /** Selectors that must be visible. */
  waitFor?: string[];
  /** Selectors that must be gone or hidden, such as a spinner. */
  waitForHidden?: string[];
  /** A JavaScript expression in the page that must be true. */
  waitForExpression?: string;
  /** The network must have been quiet for this long. */
  networkIdleMs?: number;
  timeoutMs?: number;
}
export interface ReadinessReport { fontsFailed: string[]; ms: number }

export interface CaptureOptions {
  /** CSS selectors whose bounding boxes are painted over before the screenshot. */
  mask?: string[];
  /** Selectors that must be present and visible before the capture is taken. */
  waitFor?: string[];
  /** Selectors that must be gone or hidden before the capture is taken. */
  waitForHidden?: string[];
  /** A JavaScript expression in the page that must be true before the capture is taken. */
  waitForExpression?: string;
  /** Capture the full scrollable page instead of the viewport. */
  fullPage?: boolean;
  /** Capture a single element instead of the page. */
  element?: string;
  /** Ignored in these image rectangles during comparison (not during capture). */
  ignoreRegions?: Rect[];
  timeoutMs?: number;
}

export const MASK_COLOR = '#ff00ff';

/** Chromium flags that reduce rendering variance between machines and runs. */
export function chromiumArgs(config: { noSandbox?: boolean }): string[] {
  return [
    '--font-render-hinting=none',
    '--disable-lcd-text',
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
    '--disable-features=Translate,OptimizationHints,MediaRouter,AutofillServerCommunication',
    '--disable-background-networking',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--mute-audio',
    ...(config.noSandbox ? ['--no-sandbox', '--disable-setuid-sandbox'] : []),
  ];
}

/** `pipe` makes the browser exit when this process does, even if this process is killed. */
export async function launchBrowser(cfg: Pick<Config, 'chromiumPath'>, opts: { pipe?: boolean; args?: string[]; env?: NodeJS.ProcessEnv } = {}): Promise<Browser> {
  return puppeteer.launch({
    headless: true,
    pipe: opts.pipe ?? false,
    executablePath: cfg.chromiumPath,
    args: [...chromiumArgs({ noSandbox: process.env.CHROMIUM_NO_SANDBOX === 'true' }), ...(opts.args ?? [])],
    ...(opts.env ? { env: opts.env as Record<string, string | undefined> } : {}),
    protocolTimeout: 60_000,
  });
}

/** Makes the whole browser accept any certificate. Works in one that is already open; the session has to stay attached. */
export async function ignoreCertificateErrors(browser: Browser): Promise<void> {
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Security.setIgnoreCertificateErrors', { ignore: true });
}

/** Injected before any page script runs: seeded randomness and optionally frozen time. */
function determinismScript(seed: number | undefined, frozenTime: string | undefined, seedCrypto: boolean): string {
  const cryptoPart = seedCrypto ? `
      const bytes = (a) => { const b = new Uint8Array(a.buffer, a.byteOffset, a.byteLength); for (let i = 0; i < b.length; i++) b[i] = next() * 256; return a; };
      Crypto.prototype.getRandomValues = function (a) { return bytes(a); };
      Crypto.prototype.randomUUID = function () {
        const h = Array.from(bytes(new Uint8Array(16)), (x, i) => (i === 6 ? (x & 15) | 64 : i === 8 ? (x & 63) | 128 : x).toString(16).padStart(2, '0')).join('');
        return [h.slice(0, 8), h.slice(8, 12), h.slice(12, 16), h.slice(16, 20), h.slice(20)].join('-');
      };` : '';
  const seedPart = seed === undefined ? '' : `
    (() => {
      let s = ${Math.floor(seed) >>> 0} >>> 0;
      const next = Math.random = () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };${cryptoPart}
    })();`;
  const timePart = frozenTime === undefined ? '' : `
    (() => {
      const FROZEN = ${Date.parse(frozenTime)};
      const RealDate = Date;
      class FrozenDate extends RealDate {
        constructor(...args) { if (args.length === 0) super(FROZEN); else super(...args); }
        static now() { return FROZEN; }
      }
      globalThis.Date = FrozenDate;
      performance.now = () => 0;
    })();`;
  return seedPart + timePart;
}

/** Number and date formatting, navigator.language and the Accept-Language header all follow the project's locale. */
async function emulateLocale(page: Page, locale: string): Promise<void> {
  const base = locale.split('-')[0];
  const cdp = await page.createCDPSession();
  try {
    await cdp.send('Emulation.setLocaleOverride', { locale: locale.replace(/-/g, '_') });
  } catch (err) {
    throw new Error(`the browser does not support the locale "${locale}": ${(err as Error).message}`);
  }
  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: await page.browser().userAgent(),
    acceptLanguage: base === locale ? locale : `${locale},${base}`,
  });
  // The session stays attached: detaching it would drop the overrides.
}

export async function configurePage(page: Page, setup: PageSetup): Promise<void> {
  await page.setViewport({
    width: setup.viewport.width,
    height: setup.viewport.height,
    deviceScaleFactor: setup.viewport.pixelRatio ?? 1,
  });
  await page.emulateTimezone(setup.timezone);
  await emulateLocale(page, setup.locale);
  // One call for both: each call replaces what the one before it set.
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }, { name: 'prefers-color-scheme', value: setup.viewport.colorScheme ?? 'light' }]);
  const script = determinismScript(setup.randomSeed, setup.frozenTime, setup.seedCrypto ?? false);
  if (script) await page.evaluateOnNewDocument(script);
}

const within = async <T>(work: Promise<T>, ms: number, message: string): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  work.catch(() => undefined);
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]);
  } finally { clearTimeout(timer); }
};

/**
 * Readiness pipeline, step 1-3: document loaded, fonts loaded, lazy images forced to load,
 * the application's own conditions met. Throws if the timeout is exceeded so the failure is attributed
 * to readiness rather than to a visual difference.
 */
export async function waitForReady(page: Page, opts: Readiness = {}): Promise<ReadinessReport> {
  const started = Date.now();
  const timeout = opts.timeoutMs ?? 15_000;
  await page.waitForFunction('document.readyState === "complete"', { timeout });
  await within(page.evaluate(() => document.fonts.ready.then(() => true)), timeout, 'readiness timeout: fonts did not finish loading');

  // Scroll through the page once so IntersectionObserver-based lazy loaders fire, then go back.
  await page.evaluate(async () => {
    const step = Math.max(200, window.innerHeight);
    const max = document.documentElement.scrollHeight;
    for (let y = 0; y < max; y += step) {
      window.scrollTo(0, y);
      await new Promise((r) => requestAnimationFrame(() => r(null)));
    }
    window.scrollTo(0, 0);
  });

  await page.waitForFunction(
    () => Array.from(document.images).every((img) => img.complete && (img.naturalWidth > 0 || img.getAttribute('src') === null)),
    { timeout },
  ).catch(async () => {
    const bad = await page.evaluate(() => Array.from(document.images)
      .filter((i) => !(i.complete && (i.naturalWidth > 0 || i.getAttribute('src') === null)))
      .map((i) => `${(i.currentSrc || i.src).replace(/[?#].*$/, '').slice(0, 200)} (${i.complete ? 'broken' : 'still loading'})`)).catch(() => [] as string[]);
    throw new Error(`readiness timeout: images did not finish loading${bad.length ? `: ${bad.slice(0, 5).join(', ')}${bad.length > 5 ? ` and ${bad.length - 5} more` : ''}` : ''}`);
  });

  for (const selector of opts.waitFor ?? []) {
    await page.waitForSelector(selector, { visible: true, timeout });
  }
  for (const selector of opts.waitForHidden ?? []) {
    await page.waitForSelector(selector, { hidden: true, timeout }).catch(() => { throw new Error(`readiness timeout: "${selector}" is still visible after ${timeout} ms`); });
  }
  if (opts.waitForExpression) {
    await page.waitForFunction(`Boolean(${opts.waitForExpression})`, { timeout })
      .catch((err: Error) => { throw new Error(/exceeded|timeout/i.test(err.message) ? `readiness timeout: "${opts.waitForExpression}" did not become true within ${timeout} ms` : `readiness expression failed: ${err.message}`); });
  }
  if (opts.networkIdleMs) {
    await page.waitForNetworkIdle({ idleTime: opts.networkIdleMs, timeout }).catch(() => { throw new Error(`readiness timeout: the network was not quiet for ${opts.networkIdleMs} ms within ${timeout} ms`); });
  }
  const fontsFailed = await page.evaluate(() => [...new Set(Array.from(document.fonts).filter((f) => f.status === 'error').map((f) => `${f.family} ${f.weight}`))].slice(0, 20));
  return { fontsFailed, ms: Date.now() - started };
}

/** Step 4: animations, transitions and caret are neutralised; scrollbars hidden. */
export async function applyStabilizingStyles(page: Page): Promise<void> {
  await page.evaluate(() => {
    if (document.getElementById('vr-stabilizer')) return;
    const style = document.createElement('style');
    style.id = 'vr-stabilizer';
    style.textContent = `
      *, *::before, *::after {
        animation: none !important;
        transition: none !important;
        caret-color: transparent !important;
        scroll-behavior: auto !important;
      }
      ::-webkit-scrollbar { display: none !important; }
      html { scrollbar-width: none !important; }
    `;
    document.head.appendChild(style);
    // An endless animation cannot be finished; it is taken off instead. This list includes those inside open shadow roots.
    for (const a of document.getAnimations()) { try { a.finish(); } catch { a.cancel(); } }
    for (const m of Array.from(document.querySelectorAll('video, audio')) as HTMLMediaElement[]) { m.autoplay = false; m.pause(); if (m.readyState > 0) m.currentTime = 0; }
    for (const svg of Array.from(document.querySelectorAll('svg'))) { if (svg.querySelector('animate, animateTransform, animateMotion, set')) { svg.pauseAnimations(); svg.setCurrentTime(0); } }
  });
}

/** A painted mask, kept with the capture so reviewers can see what was excluded. In page (document) coordinates until `onImage`. */
export interface MaskRect { selector: string; x: number; y: number; width: number; height: number }

/** Paints configured masks as solid boxes and returns the rectangles that were painted, not rounded. */
export async function paintMasks(page: Page, selectors: string[]): Promise<MaskRect[]> {
  if (!selectors.length) return [];
  return page.evaluate((sels, color) => {
    document.querySelectorAll('.vr-mask').forEach((n) => n.remove());
    const out: { selector: string; x: number; y: number; width: number; height: number }[] = [];
    for (const sel of sels) {
      for (const el of Array.from(document.querySelectorAll(sel))) {
        const r = (el as HTMLElement).getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const box = document.createElement('div');
        box.className = 'vr-mask';
        const x = r.left + window.scrollX, y = r.top + window.scrollY;
        box.style.cssText = `position:absolute;z-index:2147483647;pointer-events:none;background:${color};`
          + `left:${x}px;top:${y}px;width:${r.width}px;height:${r.height}px;`;
        document.body.appendChild(box);
        out.push({ selector: sel, x, y, width: r.width, height: r.height });
      }
    }
    return out;
  }, selectors, MASK_COLOR);
}

/** Rectangles of the page as whole pixels of its image. */
export const onImage = (rects: MaskRect[], pixelRatio: number): MaskRect[] => rects.map((m) => ({
  selector: m.selector, x: Math.round(m.x * pixelRatio), y: Math.round(m.y * pixelRatio), width: Math.round(m.width * pixelRatio), height: Math.round(m.height * pixelRatio),
}));

/** Paints masks and returns how many boxes were painted (the value user scripts see). */
export async function applyMasks(page: Page, selectors: string[]): Promise<number> {
  return (await paintMasks(page, selectors)).length;
}

export async function takeScreenshot(page: Page, opts: CaptureOptions): Promise<Buffer> {
  if (opts.element) {
    const handle: ElementHandle | null = await page.$(opts.element);
    if (!handle) throw new Error(`element not found for capture: ${opts.element}`);
    const bytes = await handle.screenshot({ type: 'png' });
    await handle.dispose();
    return Buffer.from(bytes);
  }
  const bytes = await page.screenshot({ type: 'png', fullPage: opts.fullPage ?? false, captureBeyondViewport: true });
  return Buffer.from(bytes);
}

/** Starts noting which elements move. Read with `layoutShifts`. */
export const watchLayout = (page: Page) => page.evaluate(() => {
  const w = window as unknown as Record<string, { o: PerformanceObserver; found: unknown[] } | undefined>;
  w.__vrLayout?.o.disconnect();
  const found: unknown[] = [];
  const o = new PerformanceObserver((list) => {
    for (const e of list.getEntries() as unknown as { sources?: { node?: Element | null; previousRect: DOMRect; currentRect: DOMRect }[] }[]) {
      for (const s of e.sources ?? []) {
        const n = s.node?.nodeType === 3 ? s.node.parentElement : s.node;
        if (!n?.tagName || n.classList.contains('vr-mask') || found.length >= 20) continue;
        const name = n.tagName.toLowerCase() + (n.id ? `#${n.id}` : n.classList[0] ? `.${n.classList[0]}` : '');
        found.push({ element: name, dx: s.currentRect.x - s.previousRect.x, dy: s.currentRect.y - s.previousRect.y });
      }
    }
  });
  o.observe({ type: 'layout-shift' });
  w.__vrLayout = { o, found };
}).catch(() => undefined);

export interface LayoutShift { element: string; dx: number; dy: number }
/** The elements that moved since `watchLayout`, each once. */
export async function layoutShifts(page: Page): Promise<LayoutShift[]> {
  const all = await page.evaluate(() => (window as unknown as Record<string, { found: unknown[] } | undefined>).__vrLayout?.found ?? []).catch(() => []) as LayoutShift[];
  return [...new Map(all.filter((s) => s.dx || s.dy).map((s) => [s.element, s])).values()];
}

/**
 * Chromium switches that let the browser reach only these hosts. Names outside the list do not resolve, addresses included,
 * so this also covers frames, web sockets and redirects. For where no sandbox works; there the script's own code is not limited.
 */
export const networkPolicyArgs = (hosts: string[]): string[] => [
  '--no-proxy-server', `--host-resolver-rules=${['MAP * ~NOTFOUND', ...hosts.map((h) => `EXCLUDE ${h}`)].join(' , ')}`,
];
/** Everything through the proxy, this machine's own addresses included. */
export const proxyArgs = (port: number): string[] => [`--proxy-server=http://127.0.0.1:${port}`, '--proxy-bypass-list=<-loopback>'];
