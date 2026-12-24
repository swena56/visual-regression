import puppeteer, { type Browser, type ElementHandle, type Page } from 'puppeteer';
import type { Config } from '../config.js';
import type { Rect } from '../compare/compare.js';

export interface Viewport {
  name: string;
  width: number;
  height: number;
}

export interface PageSetup {
  viewport: Viewport;
  timezone: string;
  locale: string;
  /** Freeze Date.now() and new Date() at this ISO instant. */
  frozenTime?: string;
  /** Seed for Math.random so randomized content renders identically. */
  randomSeed?: number;
}

export interface CaptureOptions {
  /** CSS selectors whose bounding boxes are painted over before the screenshot. */
  mask?: string[];
  /** Selectors that must be present and visible before the capture is taken. */
  waitFor?: string[];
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
export async function launchBrowser(cfg: Pick<Config, 'chromiumPath'>, opts: { pipe?: boolean } = {}): Promise<Browser> {
  return puppeteer.launch({
    headless: true,
    pipe: opts.pipe ?? false,
    executablePath: cfg.chromiumPath,
    args: chromiumArgs({ noSandbox: process.env.CHROMIUM_NO_SANDBOX === 'true' }),
    protocolTimeout: 60_000,
  });
}

/** Injected before any page script runs: seeded randomness and optionally frozen time. */
function determinismScript(seed: number | undefined, frozenTime: string | undefined): string {
  const seedPart = seed === undefined ? '' : `
    (() => {
      let s = ${Math.floor(seed) >>> 0} >>> 0;
      Math.random = () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = s;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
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

/** Device pixel ratio every capture is taken at. Recorded with each capture so reviewers see the real value. */
export const DEVICE_SCALE_FACTOR = 1;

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
    deviceScaleFactor: DEVICE_SCALE_FACTOR,
  });
  await page.emulateTimezone(setup.timezone);
  await emulateLocale(page, setup.locale);
  await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
  const script = determinismScript(setup.randomSeed, setup.frozenTime);
  if (script) await page.evaluateOnNewDocument(script);
}

/**
 * Readiness pipeline, step 1-3: document loaded, fonts loaded, lazy images forced to load,
 * required selectors visible. Throws if the timeout is exceeded so the failure is attributed
 * to readiness rather than to a visual difference.
 */
export async function waitForReady(page: Page, opts: { waitFor?: string[]; timeoutMs?: number } = {}): Promise<void> {
  const timeout = opts.timeoutMs ?? 15_000;
  await page.waitForFunction('document.readyState === "complete"', { timeout });
  await page.evaluate(() => document.fonts.ready.then(() => true));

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
  ).catch(() => {
    throw new Error('readiness timeout: images did not finish loading');
  });

  for (const selector of opts.waitFor ?? []) {
    await page.waitForSelector(selector, { visible: true, timeout });
  }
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
    document.getAnimations().forEach((a) => a.finish());
  });
}

/** A painted mask in page (document) coordinates, kept with the capture so reviewers can see what was excluded. */
export interface MaskRect { selector: string; x: number; y: number; width: number; height: number }

/** Paints configured masks as solid boxes and returns the rectangles that were painted. */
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
        out.push({ selector: sel, x: Math.round(x), y: Math.round(y), width: Math.round(r.width), height: Math.round(r.height) });
      }
    }
    return out;
  }, selectors, MASK_COLOR);
}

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
