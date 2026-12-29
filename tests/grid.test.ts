// Many new pictures at once: the grid in Review, opened by a finished run.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureClientBuilt, startLive, type Live } from './helpers/live.js';

const COUNT = 150;
const NAMES = Array.from({ length: COUNT }, (_, i) => `game${i + 1}`);

describe('grid', () => {
  let live: Live;
  let url: string;
  let runId: string;
  let browser: Browser;
  let page: Page;
  let axe: string;
  const errors: string[] = [];

  beforeAll(async () => {
    await ensureClientBuilt();
    axe = await readFile(path.resolve('node_modules/axe-core/axe.min.js'), 'utf8');
    live = await startLive({ site: (_req, res) => { res.end('<p>x'); }, scripts: { games: 'export default { run: async () => {} };\n' } });
    // The run is written down rather than made: what counts here is what a person does with 150 results.
    await live.pause();
    const { db, store } = live;
    runId = (await db.query(`INSERT INTO runs (project_id, environment, base_url, status, requested_by, finished_at) VALUES ($1, 'test', 'http://x', 'completed', 't', now()) RETURNING id`, [live.projectId])).rows[0].id;
    for (const [i, name] of NAMES.entries()) {
      // Every tenth page is much taller than the screen.
      const [width, height] = i % 10 ? [400, 300] : [400, 1600];
      const png = await sharp({ create: { width, height, channels: 3, background: { r: (i * 37) % 255, g: (i * 91) % 255, b: (i * 13) % 255 } } }).png().toBuffer();
      const { sha256, sizeBytes } = await store.put(png);
      await db.query(`INSERT INTO artifacts (sha256, size_bytes, mime) VALUES ($1, $2, 'image/png') ON CONFLICT DO NOTHING`, [sha256, sizeBytes]);
      const item = (await db.query(`INSERT INTO run_items (run_id, scenario_id, viewport, row_key, browser_key, status, finished_at) VALUES ($1, $2, 'small', $3, 'live', 'done', now()) RETURNING id`, [runId, live.scenarios.games, name])).rows[0].id;
      const def = (await db.query('INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, $2) RETURNING id', [live.scenarios.games, `${name}.lobby`])).rows[0].id;
      await db.query(
        `INSERT INTO captures (run_id, run_item_id, capture_definition_id, viewport, browser_key, status, reference_revision, current_sha256, width, height, regions, comparison, stability, mask_regions)
         VALUES ($1, $2, $3, 'small', 'live', 'missing_reference', 0, $4, $5, $6, '[]', '{}', '{}', '[]')`, [runId, item, def, sha256, width, height]);
    }
    url = await live.app.listen({ port: 0, host: '127.0.0.1' });
    browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: process.env.CHROMIUM_NO_SANDBOX === 'true' ? ['--no-sandbox'] : [] });
    page = await browser.newPage();
    page.on('pageerror', (e) => errors.push(String(e)));
    await page.setViewport({ width: 1440, height: 900 });
  }, 120_000);
  afterAll(async () => { await browser?.close(); await live?.stop(); });

  const press = (text: string) => page.waitForFunction((t) => {
    const b = [...document.querySelectorAll('button')].filter((x) => x.textContent?.trim().startsWith(t) && !x.disabled).at(-1);
    b?.click();
    return !!b;
  }, { timeout: 20_000 }, text);
  const shows = (text: string) => page.waitForFunction((t) => document.body.innerText.includes(t), { timeout: 20_000 }, text);
  const references = async () => (await live.db.query<{ key: string }>(`SELECT d.key FROM reference_heads h JOIN capture_definitions d ON d.id = h.capture_definition_id WHERE h.current_revision > 0`)).rows.map((r) => r.key);

  it('opens from the run with everything ticked, loads only what is in sight, and works at every size', async () => {
    let thumbs = 0;
    page.on('request', (r) => { if (r.url().includes('/thumb')) thumbs++; });
    await page.goto(`${url}/#/runs?id=${runId}`, { waitUntil: 'domcontentloaded' });
    await press('Review 150 new screenshots');
    await shows('150 of 150 pictures ticked');
    await shows('applies to 150 selected');
    await page.waitForFunction(() => [...document.querySelectorAll('li img')].some((i) => (i as HTMLImageElement).naturalWidth > 192), { timeout: 20_000 });
    expect(thumbs).toBeLessThan(75);
    expect(await page.$$eval('li', (all) => all.filter((l) => l.textContent?.includes('top only')).length)).toBe(15);
    for (const width of [1440, 820, 390]) {
      await page.setViewport({ width, height: 900 });
      await shows('150 of 150 pictures ticked');
      const wide = await page.$eval('li img', (i) => i.getBoundingClientRect().width);
      expect(wide).toBeGreaterThan(260);
      await page.evaluate(axe);
      const found = await page.evaluate(async () => (await (window as any).axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }))
        .violations.flatMap((v: any) => v.nodes.map((n: any) => `${v.id} | ${n.target.join(' ')} | ${n.any[0]?.message ?? ''}`)));
      expect(found.slice(0, 5)).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
    }
    await page.setViewport({ width: 1440, height: 900 });
  });

  it('keeps what is ticked while one picture is looked at, and promotes the others', async () => {
    // One by its picture, one by keyboard.
    await page.locator('li:nth-of-type(3) img').click();
    await page.focus('input[aria-label="game7.lobby, small, games"]');
    await page.keyboard.press('Space');
    await shows('148 of 150 pictures ticked');
    await page.evaluate(() => [...document.querySelectorAll('li button')].find((b) => b.textContent?.includes('game7.lobby'))!.dispatchEvent(new MouseEvent('click', { bubbles: true })));
    await page.waitForSelector('button[aria-label="Back to the grid"]');
    expect(page.url()).toContain('capture=');
    await page.goBack();
    await shows('148 of 150 pictures ticked');
    // Letters that act on an open capture do nothing here.
    await page.keyboard.press('j');
    await page.keyboard.press('x');
    await shows('148 of 150 pictures ticked');
    await press('Promote to reference');
    await page.waitForSelector('[role="dialog"]');
    await shows('Promote 148 references');
    await press('Promote 148 references');
    await shows('Promoted 148 references');
    const approved = await references();
    expect(approved).toHaveLength(148);
    expect(approved).not.toContain('game3.lobby');
    expect(approved).not.toContain('game7.lobby');
    // The two that are left come first, and nothing applies to a capture that is out of sight.
    await shows('0 of 2 pictures ticked');
    expect(await page.$$eval('li input', (all) => all.slice(0, 3).map((i) => (i as HTMLInputElement).disabled))).toEqual([false, false, true]);
    await page.keyboard.press('a');
    await new Promise((r) => setTimeout(r, 300));
    expect((await live.db.query(`SELECT count(*)::int AS n FROM captures WHERE review_status = 'pending'`)).rows[0].n).toBe(2);
    expect(errors).toEqual([]);
  });
});
