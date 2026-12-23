import { createHash } from 'node:crypto';
import { pngSize } from '../services/dimensions.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFile, stat } from 'node:fs/promises';
import type { Browser, Page } from 'puppeteer';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { compareImages, type Rect } from '../compare/compare.js';
import {
  paintMasks, type MaskRect, DEVICE_SCALE_FACTOR, applyMasks, applyStabilizingStyles, configurePage, launchBrowser, takeScreenshot, waitForReady,
  type CaptureOptions, type PageSetup,
} from '../capture/engine.js';
import { captureStable, DEFAULT_STABILITY, type StabilityPolicy } from '../capture/stability.js';
import { ProjectSettings } from '../routes/schemas.js';
import { decryptSecret } from '../security/secrets.js';
import { signInWithProfile } from '../capture/login.js';
import { ensureSdkPackage } from '../scripts/sdkPackage.js';

/**
 * Native dynamic import. Kept in its own function so bundlers and test transforms do not rewrite
 * the specifier: scripts must load as plain ESM, exactly as Node loads them in production.
 */
const loadScriptModule = new Function('specifier', 'return import(specifier)') as (s: string) => Promise<any>;

/** Infrastructure problem: the browser died or the worker lost its environment. Retryable. */
export class InfraError extends Error {}
/** The scenario script failed or timed out. Not retried. */
export class ScriptError extends Error {}

export interface RunItemRow {
  id: string;
  run_id: string;
  scenario_id: string;
  viewport: string;
  browser_key: string;
}

export interface ExecutionResult {
  captures: number;
  diagnostics: Diagnostics;
}

export interface Diagnostics {
  browserVersion?: string;
  consoleErrors: string[];
  failedRequests: string[];
  /** Pages the script opened that the server answered with an error (404, 500, ...). They are still captured. */
  pageHttpErrors?: string[];
  pageErrors: string[];
  logs: string[];
  stepTimings?: Record<string, number>;
}

interface Deps {
  db: Db;
  store: ArtifactStore;
  config: Config;
  log: (msg: string) => void;
}

const sha = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

/**
 * Executes one run item (scenario x viewport) in its own browser process and browser context.
 * Every capture is compared against the current reference head and persisted before the next
 * checkpoint starts, so an aborted run keeps the results it already produced.
 *
 * Abort: the caller aborts `signal`; the browser process is killed with SIGKILL, which unblocks any
 * pending protocol call. The caller treats the resulting error as a cancellation.
 */
export async function executeRunItem(
  deps: Deps,
  item: RunItemRow,
  signal: AbortSignal,
  onHeartbeat: () => void,
): Promise<ExecutionResult> {
  const { db, config } = deps;

  const runRes = await db.query<{ project_id: string; base_url: string; environment: string; settings: unknown; script_path: string; scenario_name: string }>(
    `SELECT r.project_id, r.base_url, r.environment, p.settings, s.script_path, s.name AS scenario_name
       FROM run_items i
       JOIN runs r ON r.id = i.run_id
       JOIN projects p ON p.id = r.project_id
       JOIN scenarios s ON s.id = i.scenario_id
      WHERE i.id = $1`,
    [item.id],
  );
  const row = runRes.rows[0];
  if (!row) throw new ScriptError('run item no longer exists');
  const settings = ProjectSettings.parse(row.settings ?? {});
  const viewportSize = settings.viewports[item.viewport];
  if (!viewportSize) throw new ScriptError(`viewport "${item.viewport}" is not defined for this project`);
  const viewport = { name: item.viewport, ...viewportSize };

  const scriptFile = path.join(config.scriptsDir, row.script_path);
  const scriptStat = await stat(scriptFile).catch(() => null);
  if (!scriptStat) throw new ScriptError(`script file not found: ${row.script_path}`);
  // Content hash identifies the exact script revision that produced a capture.
  const scriptRevision = sha(await readFile(scriptFile));
  let mod: { default?: { run?: unknown; viewports?: string[] } };
  await ensureSdkPackage(config.scriptsDir);
  try {
    // mtime busts the module cache so edits take effect on the next run without a restart.
    mod = await loadScriptModule(`${pathToFileURL(scriptFile).href}?v=${scriptStat.mtimeMs}`);
  } catch (err) {
    throw new ScriptError(`script failed to load: ${(err as Error).message}`);
  }
  if (!mod.default || typeof mod.default.run !== 'function') {
    throw new ScriptError('script must default-export defineScenario({ ..., run }) ');
  }
  const scenario = mod.default as { run: (ctx: unknown) => Promise<void> };

  const diagnostics: Diagnostics = { consoleErrors: [], failedRequests: [], pageErrors: [], logs: [] };
  // Masks added by the script (actions.mask) apply to every later checkpoint in this item.
  const persistentMasks: string[] = [];
  // Network mocks registered by the script. Interception is enabled on first use.
  const mocks: { urlIncludes: string; status: number; contentType: string; body: string }[] = [];
  let interceptionOn = false;
  const timings: Record<string, number> = {};
  const policy: StabilityPolicy = { ...DEFAULT_STABILITY, ...settings.stability };
  const comparison = settings.comparison;
  const setup: PageSetup = {
    viewport,
    timezone: settings.timezone,
    locale: settings.locale,
    frozenTime: settings.frozenTime,
    randomSeed: settings.randomSeed,
  };

  let browser: Browser | undefined;
  let crashed = false;
  let captureCount = 0;
  const onAbort = () => {
    if (browser) browser.process()?.kill('SIGKILL');
  };
  signal.addEventListener('abort', onAbort);

  const heartbeat = setInterval(onHeartbeat, 5_000);
  try {
    if (signal.aborted) throw new InfraError('cancelled before start');
    browser = await launchBrowser(config);
    const browserRef = browser;
    browserRef.on('disconnected', () => {
      if (!signal.aborted) crashed = true;
    });
    diagnostics.browserVersion = await browserRef.version();
    if (signal.aborted) throw new InfraError('cancelled');

    const context = await browserRef.createBrowserContext();
    const page: Page = await context.newPage();
    page.on('console', (msg) => { if (msg.type() === 'error') diagnostics.consoleErrors.push(msg.text()); });
    page.on('pageerror', (err) => diagnostics.pageErrors.push(String(err)));
    page.on('response', (res) => {
      const req = res.request();
      if (res.status() < 400 || !req.isNavigationRequest() || req.frame() !== page.mainFrame()) return;
      (diagnostics.pageHttpErrors ??= []).push(`${res.status()} ${res.url().replace(/[?#].*$/, '')}`);
    });
    page.on('requestfailed', (req) => diagnostics.failedRequests.push(`${req.method()} ${req.url()} ${req.failure()?.errorText ?? ''}`));
    await configurePage(page, setup);

    const timeoutMs = settings.scriptTimeoutMs;
    const ctx = {
      page,
      env: { ...settings.env, BASE_URL: row.base_url, ENVIRONMENT: row.environment, VIEWPORT: viewport.name },
      baseUrl: row.base_url,
      viewport: { name: viewport.name, width: viewport.width, height: viewport.height },
      log: (m: string) => diagnostics.logs.push(String(m)),
      actions: {
        waitForReady: (o?: { waitFor?: string[]; timeoutMs?: number }) => waitForReady(page, o),
        mask: async (sels: string[]) => {
          persistentMasks.push(...sels);
          return applyMasks(page, [...persistentMasks]);
        },
        mockResponse: async (m: { urlIncludes: string; status: number; contentType: string; body: string }) => {
          mocks.push(m);
          if (interceptionOn) return;
          interceptionOn = true;
          await page.setRequestInterception(true);
          page.on('request', (req) => {
            const hit = mocks.find((x) => req.url().includes(x.urlIncludes));
            if (hit) {
              req.respond({ status: hit.status, contentType: hit.contentType, body: hit.body }).catch(() => undefined);
            } else {
              req.continue().catch(() => undefined);
            }
          });
        },
        login: async (name: string) => {
          const profile = settings.authProfiles[name];
          if (!profile) throw new ScriptError(`auth profile "${name}" is not defined for this project`);
          let password: string;
          try {
            password = decryptSecret(profile.passwordCipher);
          } catch {
            throw new ScriptError(`cannot decrypt credentials for profile "${name}": check SECRET_KEY`);
          }
          await signInWithProfile(page, profile, password, row.base_url);
          // Never log the password or the typed values.
          diagnostics.logs.push(`signed in with profile "${name}"`);
        },
      },
      capture: async (key: string, opts: CaptureOptions = {}) => {
        if (signal.aborted) throw new InfraError('cancelled');
        const started = Date.now();
        const result = await captureCheckpoint(deps, {
          item, settings, row, key, opts, page, policy, comparison, signal, persistentMasks,
          viewportName: viewport.name, scriptRevision,
        });
        timings[key] = Date.now() - started;
        captureCount++;
        return result;
      },
    };

    const runPromise = scenario.run(ctx);
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ScriptError(`scenario exceeded ${timeoutMs} ms`)), timeoutMs);
    });
    const abortPromise = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(new InfraError('cancelled')), { once: true });
    });
    // Losing branches of the race must not surface as unhandled rejections later.
    timeout.catch(() => undefined);
    abortPromise.catch(() => undefined);
    try {
      await Promise.race([runPromise, timeout, abortPromise]);
    } catch (err) {
      runPromise.catch(() => undefined);
      if (err instanceof ScriptError || err instanceof InfraError) throw err;
      throw new ScriptError((err as Error).message ?? String(err));
    } finally {
      clearTimeout(timer);
    }
    diagnostics.stepTimings = timings;
    return { captures: captureCount, diagnostics };
  } catch (err) {
    if (crashed && !(err instanceof ScriptError)) {
      throw new InfraError('browser crashed or disconnected');
    }
    if (signal.aborted) throw new InfraError('cancelled');
    if (err instanceof ScriptError || err instanceof InfraError) throw err;
    throw new InfraError((err as Error).message ?? String(err));
  } finally {
    clearInterval(heartbeat);
    signal.removeEventListener('abort', onAbort);
    if (browser) {
      await browser.close().catch(() => browser?.process()?.kill('SIGKILL'));
    }
    diagnostics.stepTimings = timings;
  }
}

interface CheckpointArgs {
  item: RunItemRow;
  settings: ReturnType<typeof ProjectSettings.parse>;
  row: { project_id: string };
  key: string;
  opts: CaptureOptions;
  page: Page;
  policy: StabilityPolicy;
  comparison: ReturnType<typeof ProjectSettings.parse>['comparison'];
  signal: AbortSignal;
  persistentMasks: string[];
  viewportName: string;
  scriptRevision: string;
}

/**
 * Refuses to capture an empty tab or the browser's own error page. Either would be a stable image that, once
 * approved, passes forever without checking anything. A page a script builds with setContent is allowed.
 */
async function assertPageOpen(page: Page, key: string): Promise<void> {
  const url = page.url();
  if (url.startsWith('chrome-error:')) {
    throw new ScriptError(`cannot capture "${key}": the page did not load. Check the address and that the site is running.`);
  }
  if (url !== 'about:blank') return;
  const empty = await page.evaluate(() => !document.body || (document.body.children.length === 0 && !document.body.innerText.trim()));
  if (empty) throw new ScriptError(`cannot capture "${key}": no page is open. Add a "Navigate to URL" step before it.`);
}

/** One named checkpoint: stabilise, classify, compare to the reference head, persist. */
async function captureCheckpoint(deps: Deps, a: CheckpointArgs): Promise<void> {
  const { db, store } = deps;
  const started = Date.now();
  await assertPageOpen(a.page, a.key);

  // 1. Stable capture definition row (created on first use, then reused by key).
  const def = await db.query<{ id: string }>(
    `INSERT INTO capture_definitions (scenario_id, key)
       SELECT scenario_id, $2 FROM run_items WHERE id = $1
     ON CONFLICT (scenario_id, key) DO UPDATE SET key = EXCLUDED.key
     RETURNING id`,
    [a.item.id, a.key],
  );
  const captureDefinitionId = def.rows[0].id;

  // 2. Readiness, masks and freezing, then bounded stable frame acquisition.
  const masks = [...a.persistentMasks, ...(a.opts.mask ?? [])];
  let maskRects: MaskRect[] = [];
  const report = await captureStable(
    async () => {
      await waitForReady(a.page, { waitFor: a.opts.waitFor, timeoutMs: a.opts.timeoutMs });
      await applyStabilizingStyles(a.page);
      const painted = await paintMasks(a.page, masks);
      maskRects = a.opts.element ? await toElementRelative(a.page, a.opts.element, painted) : painted;
    },
    () => takeScreenshot(a.page, a.opts),
    a.policy,
  );

  const current = report.frame;
  const currentPut = await store.put(current);
  await ensureArtifactRow(db, currentPut.sha256, current.length);


  // 3. Compare against the current reference head (if any).
  const head = await db.query<{ id: string; current_revision: number; current_sha256: string | null }>(
    `SELECT id, current_revision, current_sha256 FROM reference_heads
      WHERE capture_definition_id = $1 AND viewport = $2 AND browser_key = $3`,
    [captureDefinitionId, a.viewportName, a.item.browser_key],
  );
  const headRow = head.rows[0];
  // A retired page that is captured again is in use again, so its next disappearance must be reported.
  if (headRow) await db.query('UPDATE reference_heads SET retired_at = NULL, retired_by = NULL WHERE id = $1 AND retired_at IS NOT NULL', [headRow.id]);

  let status: string;
  let referenceSha: string | null = null;
  let diffSha: string | null = null;
  let cmp: Awaited<ReturnType<typeof compareImages>> | null = null;
  const ignore: Rect[] = a.opts.ignoreRegions ?? [];

  if (!report.stable) {
    status = 'unstable';
  } else if (!headRow || headRow.current_revision === 0 || !headRow.current_sha256) {
    status = 'missing_reference';
  } else {
    referenceSha = headRow.current_sha256;
    const referenceBytes = await store.read(referenceSha);
    cmp = await compareImages(current, referenceBytes, {
      colorThreshold: a.comparison.colorThreshold,
      includeAntialiasing: a.comparison.includeAntialiasing,
      ignoreRegions: ignore,
      diffColor: a.comparison.diffColor,
    });
    const allowed = Math.floor((a.comparison.maxMismatchPct / 100) * cmp.current.width * cmp.current.height);
    // A size change is always reported, whatever the allowed difference.
    status = cmp.dimensionsMatch && cmp.mismatchPixels <= allowed ? 'passed' : 'visual_change';
    if (status !== 'passed') {
      const diffPut = await store.put(cmp.diffPng);
      await ensureArtifactRow(db, diffPut.sha256, cmp.diffPng.length);
      diffSha = diffPut.sha256;
    }
  }

  await db.query(
    `INSERT INTO captures (
       run_id, run_item_id, capture_definition_id, viewport, browser_key, status,
       reference_head_id, reference_revision, reference_sha256, current_sha256, diff_sha256,
       width, height, reference_width, reference_height, mismatch_pixels, mismatch_pct,
       masked_mismatch_pixels, regions, comparison, stability, duration_ms, mask_regions)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23
     `,
    [
      a.item.run_id,
      a.item.id,
      captureDefinitionId,
      a.viewportName,
      a.item.browser_key,
      status,
      headRow?.id ?? null,
      headRow?.current_revision ?? 0,
      referenceSha,
      currentPut.sha256,
      diffSha,
      cmp?.current.width ?? pngSize(current)?.width ?? null,
      cmp?.current.height ?? pngSize(current)?.height ?? null,
      cmp?.reference.width ?? null,
      cmp?.reference.height ?? null,
      cmp?.mismatchPixels ?? null,
      cmp?.mismatchPct ?? null,
      cmp ? cmp.mismatchPixels : null,
      JSON.stringify(cmp?.regions ?? report.changingRegions),
      JSON.stringify({ ...(cmp?.comparison ?? a.comparison), ignoreRegions: ignore, maskSelectors: masks, mode: 'pixelmatch', alignment: cmp?.alignment ?? null }),
      JSON.stringify({
        stable: report.stable,
        attempts: report.attempts,
        policy: report.policy,
        reason: report.reason ?? null,
        deviceScaleFactor: DEVICE_SCALE_FACTOR,
        pairs: report.pairs.map((p) => ({ attempt: p.attempt, pair: p.pair, mismatchPct: p.mismatchPct, dimensionsMatch: p.dimensionsMatch })),
        changingRegions: report.changingRegions,
        scriptRevision: a.scriptRevision,
      }),
      Date.now() - started,
      // Rectangles are in image coordinates: page coordinates for full-page captures, element-relative for element captures.
      JSON.stringify(maskRects),
    ],
  );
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


async function ensureArtifactRow(db: Db, sha256: string, size: number): Promise<void> {
  await db.query(
    `INSERT INTO artifacts (sha256, size_bytes, mime) VALUES ($1, $2, 'image/png')
     ON CONFLICT (sha256) DO NOTHING`,
    [sha256, size],
  );
}
