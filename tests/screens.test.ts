// Dark mode, language and pixel density belong to a screen size: what the page is told, and where things are in the picture.
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { environmentChanges } from '../src/server/capture/environment.js';
import type { PageSnapshot, SnapNode } from '../src/server/capture/snapshot.js';
import { STYLE_PROPS } from '../src/server/capture/snapshot.js';
import { explain, explainUnstable } from '../src/server/compare/pageDiff.js';
import { previewPromotion, promoteCaptures } from '../src/server/services/references.js';
import { templatePrompt } from '../src/server/services/uiPrompt.js';
import { ProjectSettings, ViewportSchema } from '../src/server/routes/schemas.js';
import { startLive, type Live } from './helpers/live.js';

const REPORT = `
export default { run: async ({ page, baseUrl, viewport, capture, log }) => {
  await page.goto(baseUrl);
  const facts = await page.evaluate(() => ({
    dark: matchMedia('(prefers-color-scheme: dark)').matches, calm: matchMedia('(prefers-reduced-motion: reduce)').matches,
    ratio: devicePixelRatio, language: navigator.language, number: (1234.5).toLocaleString(), size: [innerWidth, innerHeight],
  }));
  log(JSON.stringify({ ...facts, viewport }));
  await capture('page', { fullPage: true, mask: ['.clock'] });
  await capture('card', { element: '.card', mask: ['.clock'] });
} };
`;
const DARK = { width: 400, height: 300, colorScheme: 'dark', locale: 'de-DE', pixelRatio: 2 };

/** The colour of one pixel. */
async function pixel(png: Buffer, x: number, y: number): Promise<number[]> {
  return [...await sharp(png).extract({ left: x, top: y, width: 1, height: 1 }).removeAlpha().raw().toBuffer()];
}

describe('settings', () => {
  it('take a colour scheme, a language and a density, and refuse what no picture should be', () => {
    expect(ViewportSchema.parse(DARK)).toEqual(DARK);
    // Nothing is filled in, so stored settings and exports of existing projects stay as they are.
    expect(ViewportSchema.parse({ width: 400, height: 300 })).toEqual({ width: 400, height: 300 });
    const problem = (v: object) => ViewportSchema.safeParse({ width: 400, height: 300, ...v }).error?.issues[0].message;
    expect(problem({ locale: 'german!' })).toContain('de-DE');
    expect(problem({ pixelRatio: 4 })).toBeTruthy();
    expect(problem({ colorScheme: 'sepia' })).toBeTruthy();
    expect(problem({ width: 3840, height: 2160, pixelRatio: 2 })).toBeUndefined();
    expect(problem({ width: 3840, height: 2160, pixelRatio: 3 })).toContain('7680×4320');
    expect(ProjectSettings.parse({ viewports: { 'desktop dark': DARK } }).viewports['desktop dark']).toEqual(DARK);
  });
});

describe('environment', () => {
  it('names a changed colour scheme, and takes a record without one as light', () => {
    const old = { browser: 'Chrome/1', pixelRatio: 1 };
    expect(environmentChanges(old, { ...old, colorScheme: 'light' })).toEqual([]);
    expect(environmentChanges(old, { ...old, colorScheme: 'dark' })).toEqual(['colour scheme: light → dark']);
    expect(environmentChanges({ ...old, colorScheme: 'dark' }, { ...old, colorScheme: 'light', pixelRatio: 2 })).toEqual(['pixel ratio: 1 → 2', 'colour scheme: dark → light']);
  });
});

describe('explaining a change in a dense picture', () => {
  const styles = [STYLE_PROPS.map(() => 'x')];
  const node = (n: Partial<SnapNode>): SnapNode => ({ p: 0, tag: 'div', nth: 1, s: 0, x: 0, y: 0, w: 400, h: 300, ...n });
  const page = (y: number, text: string, ratio?: number): PageSnapshot => ({ styles, truncated: false, ...(ratio ? { ratio } : {}),
    nodes: [node({ p: -1, tag: 'body' }), node({ id: 'box', x: 100, y, w: 50, h: 20 }), node({ tag: 'p', x: 10, y: 250, w: 80, h: 16, text })] });
  const image = { width: 800, height: 600 };

  it('puts boxes where they are in the picture, and gives distances in pixels of the page', () => {
    const { explanation } = explain(page(200, 'a', 2), page(212, 'b', 2), { regions: [{ x: 200, y: 400, width: 100, height: 64 }, { x: 20, y: 500, width: 160, height: 32 }], mismatchPct: 1, alignment: null, current: image, reference: image });
    expect(explanation.changes.map((c) => [c.kind, c.detail, c.box])).toEqual([
      ['text', 'text changed from “a” to “b”', { x: 20, y: 500, width: 160, height: 32 }],
      ['moved', 'moved 12 px down', { x: 200, y: 424, width: 100, height: 40 }],
    ]);
    expect(explanation.regions).toEqual([1, 0]);
  });

  it('finds the element under changed pixels, and the one that never settles', () => {
    const area = { x: 210, y: 410, width: 20, height: 20 };
    const same = explain(page(200, 'a', 2), page(200, 'a', 2), { regions: [area], mismatchPct: 1, alignment: null, current: image, reference: image });
    expect(same.explanation.changes[0]).toMatchObject({ kind: 'rendering', element: expect.stringContaining('box') });
    expect(explainUnstable(page(200, '10:01', 2), page(200, '10:02', 2), [{ x: 20, y: 500, width: 160, height: 32 }])).toMatchObject([{ selector: expect.stringContaining('p'), box: { x: 20, y: 500, width: 160, height: 32 } }]);
  });
});

describe('screens', () => {
  let live: Live;
  let shift = 0;
  beforeAll(async () => {
    live = await startLive({
      site: (_req, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.end(`<!doctype html><meta charset="utf-8"><title>x</title><style>
          body { margin: 0; background: #fff; color: #000 } @media (prefers-color-scheme: dark) { body { background: #111; color: #eee } }
          .card { position: absolute; left: 100px; top: ${200 + shift}px; width: 60px; height: 40px; background: #08f }
          .clock { position: absolute; left: 10px; top: 5px; width: 30px; height: 20px }
          .end { position: absolute; top: 700px; margin: 0; height: 20px }
        </style><div class="card" id="card"><i class="clock"></i></div><p class="end">end</p>`);
      },
      settings: { locale: 'en-US', viewports: { small: { width: 400, height: 300 }, dark: DARK } },
      scripts: { report: REPORT },
    });
    await live.db.query(`UPDATE scenarios SET viewports = '{small,dark}'`);
  }, 60_000);
  afterAll(async () => { await live?.stop(); });

  /** The captures of a run, by screen and checkpoint, and what the page said about itself. */
  const run = async () => {
    const { id } = await live.run('report');
    const rows = (await live.db.query('SELECT c.*, d.key FROM captures c JOIN capture_definitions d ON d.id = c.capture_definition_id WHERE run_id = $1', [id])).rows;
    const items = (await live.db.query('SELECT viewport, status, error, diagnostics FROM run_items WHERE run_id = $1', [id])).rows;
    expect(items.map((i) => i.error)).toEqual([null, null]);
    const says = Object.fromEntries(items.map((i) => [i.viewport, JSON.parse(i.diagnostics.logs[0])]));
    return { rows, says, of: (viewport: string, key: string) => rows.find((r) => r.viewport === viewport && r.key === key)! };
  };

  it('tell the page what it is drawn for, each on its own, and put masks where they belong', async () => {
    const { says, of } = await run();
    expect(says.small).toEqual({ dark: false, calm: true, ratio: 1, language: 'en-US', number: '1,234.5', size: [400, 300], viewport: { name: 'small', width: 400, height: 300 } });
    expect(says.dark).toEqual({ dark: true, calm: true, ratio: 2, language: 'de-DE', number: '1.234,5', size: [400, 300], viewport: { name: 'dark', ...DARK } });
    expect(of('small', 'page')).toMatchObject({ width: 400, height: 720, environment: { colorScheme: 'light', pixelRatio: 1, locale: 'en-US' } });
    expect(of('dark', 'page')).toMatchObject({ width: 800, height: 1440, environment: { colorScheme: 'dark', pixelRatio: 2, locale: 'de-DE' }, stability: { deviceScaleFactor: 2 } });
    expect(of('dark', 'card')).toMatchObject({ width: 120, height: 80 });

    for (const [viewport, ratio, background] of [['small', 1, [255, 255, 255]], ['dark', 2, [17, 17, 17]]] as const) {
      const shot = await live.store.read(of(viewport, 'page').current_sha256);
      expect(await pixel(shot, 5, 5)).toEqual(background);
      expect(of(viewport, 'page').mask_regions).toEqual([{ selector: '.clock', x: 110 * ratio, y: 205 * ratio, width: 30 * ratio, height: 20 * ratio }]);
      expect(of(viewport, 'card').mask_regions).toEqual([{ selector: '.clock', x: 10 * ratio, y: 5 * ratio, width: 30 * ratio, height: 20 * ratio }]);
      // The recorded rectangle is exactly the painted one: magenta at its corners, blue just outside.
      for (const key of ['page', 'card']) {
        const bytes = await live.store.read(of(viewport, key).current_sha256);
        const [m] = of(viewport, key).mask_regions;
        expect(await pixel(bytes, m.x, m.y)).toEqual([255, 0, 255]);
        expect(await pixel(bytes, m.x + m.width - 1, m.y + m.height - 1)).toEqual([255, 0, 255]);
        expect(await pixel(bytes, m.x - 1, m.y)).toEqual([0, 136, 255]);
        expect(await pixel(bytes, m.x + m.width, m.y + m.height - 1)).toEqual([0, 136, 255]);
      }
    }
  });

  it('have their own references, and show a change where it is in the dense picture', async () => {
    const first = await run();
    await promoteCaptures(live.db, { items: first.rows.map((r) => ({ captureId: r.id, expectedRevision: 0 })), reviewer: 'a', comment: '' });
    expect((await run()).rows.map((r) => r.status)).toEqual(['passed', 'passed', 'passed', 'passed']);
    shift = 12;
    const moved = (await run()).of('dark', 'page');
    shift = 0;
    expect(moved.status).toBe('visual_change');
    expect(moved.explanation.changes[0]).toMatchObject({ kind: 'moved', detail: 'moved 12 px down', box: { x: 200, y: 424, width: 120, height: 80 } });
    const prompt = templatePrompt({ ...moved, project_name: 'p', scenario_name: 's', base_url: null, environment: null, screen: moved.environment });
    expect(prompt).toContain('Colour scheme: dark');
    expect(prompt).toContain('Pixel ratio: 2');
  });

  it('ask before a reference is replaced by one of another colour scheme', async () => {
    await live.db.query(`UPDATE projects SET settings = jsonb_set(settings, '{viewports,small}', '{"width": 400, "height": 300, "colorScheme": "dark"}')`);
    const capture = (await run()).of('small', 'page');
    expect(capture.status).toBe('visual_change');
    expect(JSON.stringify(await previewPromotion(live.db, [capture.id]))).toContain('colour scheme: light → dark');
  });
});
