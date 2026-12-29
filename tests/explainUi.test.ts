// How a change, an unstable page and a failed scenario are explained in the browser. Results come from real runs.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileSteps } from '../src/server/scripts/builder.js';
import { promoteCaptures } from '../src/server/services/references.js';
import { withDefaults } from '../src/server/routes/schemas.js';
import { createRun } from '../src/server/services/runs.js';
import { ScenarioStepsSchema } from '../src/shared/steps.js';
import { freePort } from './helpers/pg.js';
import { ensureClientBuilt, startLive, type Live } from './helpers/live.js';

let live: Live, browser: Browser, page: Page, base: string, axe: string;
let broken = false;
let changed = '', unstable = '', failed = '', aside = '', retried = '';
const problems: string[] = [];

const header = () => `<header class="site" style="background:#eee;padding:10px"><h1 style="margin:0">Shop</h1>${broken ? '' : '<button id="pay">Pay now</button>'}</header>`;
const steps = (name: string, list: unknown[]) => compileSteps(ScenarioStepsSchema.parse({ name, viewports: ['small'], steps: list }), '@visual-regression/sdk');
/** Two pages with the same header, in one scenario. */
const PAGES = [{ type: 'navigate', url: '/' }, { type: 'capture', key: 'front', fullPage: true }, { type: 'navigate', url: '/help' }, { type: 'capture', key: 'help', fullPage: true }];

beforeAll(async () => {
  await ensureClientBuilt();
  axe = await readFile(path.resolve('node_modules/axe-core/axe.min.js'), 'utf8');
  live = await startLive({
    site: (req, res) => {
      if (req.url?.startsWith('/api/')) { res.statusCode = 503; res.end('down'); return; }
      res.setHeader('content-type', 'text/html');
      if (req.url === '/clock') { res.end(`<h1>Status</h1><p>Now <span class="clock" style="display:inline-block;width:12em;overflow:hidden">0</span></p><script>setInterval(() => { document.querySelector('.clock').textContent = performance.now(); }, 5)</script>`); return; }
      const row = '<p style="height:300px;margin:0">filler</p>';
      res.end(`<body style="margin:0;font:16px sans-serif">${header()}${req.url === '/help' ? '<p>How can we help?</p>' : `${row}<p class="note">Ships ${broken ? 'never' : 'today'}</p>`}</body>`);
    },
    scripts: {
      shop: steps('shop', PAGES),
      clock: steps('clock', [{ type: 'navigate', url: '/clock' }, { type: 'capture', key: 'status' }]),
      slow: steps('slow', [{ type: 'navigate', url: '/' }, { type: 'wait', ms: 1500 }, { type: 'wait', ms: 2500, note: 'nearly there' }, { type: 'capture', key: 'end' }]),
      cart: steps('cart', [{ type: 'navigate', url: '/' }, { type: 'customJs', code: `await page.evaluate(() => fetch('/api/stock?n=1')); throw new Error('the cart is empty');` }]),
      search: steps('search', [{ type: 'navigate', url: '/' }, { type: 'customJs', code: `await page.evaluate(() => fetch('/api/stock?n=2')); throw new Error('nothing found');` }]),
      broken: steps('broken', [{ type: 'navigate', url: '/' }, { type: 'customJs', code: `throw new Error('no such product');` }]),
    },
  });
  const first = await live.run('shop');
  await promoteCaptures(live.db, { items: first.captures.map((c) => ({ captureId: c.id, expectedRevision: 0 })), reviewer: 'r', comment: '' });
  broken = true;
  changed = (await live.run('shop')).id;
  unstable = (await live.run('clock')).id;
  failed = (await live.run('broken')).id;
  await live.app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(live.app.server.address() as { port: number }).port}`;
  browser = await puppeteer.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: process.env.CHROMIUM_NO_SANDBOX === 'true' ? ['--no-sandbox'] : [] });
  page = await open(1440);
});
afterAll(async () => { await browser?.close(); await live?.stop(); });

async function open(width: number): Promise<Page> {
  const p = await (await browser.createBrowserContext()).newPage();
  await p.setViewport({ width, height: width < 1000 ? 844 : 900, isMobile: width < 1000, hasTouch: width < 1000 });
  p.on('pageerror', (err) => problems.push(`${width} px: ${String(err)}`));
  return p;
}
const go = async (route: string, on = page) => {
  await on.goto(`${base}/#/${route}`, { waitUntil: 'domcontentloaded' });
  await on.reload({ waitUntil: 'networkidle0' });
};
const shows = (text: string, on = page) => on.waitForFunction((x) => document.body.innerText.includes(x), { timeout: 15_000 }, text);
const press = (label: string, on = page) => on.locator(`::-p-xpath(//button[contains(normalize-space(), "${label}")])`).click();
/** Accessibility problems, and sideways scrolling, of what is on the screen. */
async function scan(where: string, on = page): Promise<void> {
  await on.evaluate(axe);
  const found = await on.evaluate(async () => (await (window as any).axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }))
    .violations.flatMap((v: any) => v.nodes.map((n: any) => `${v.id} | ${n.target.join(' ')} | ${n.html.slice(0, 160)} | ${n.any[0]?.message ?? ''}`)));
  problems.push(...found.map((f: string) => `${where}: ${f}`));
  const over = await on.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (over > 0) problems.push(`${where}: scrolls sideways by ${over} px`);
}
const picture = async (name: string, on = page) => { if (process.env.VR_SHOTS) await on.screenshot({ path: path.join(process.env.VR_SHOTS, `${name}.png`) as `${string}.png` }); };

describe('explanations in the browser', () => {
  it('says what changed, follows a click on a changed region, and points at a change from the list', async () => {
    await go(`review?runId=${changed}`);
    await shows('button#pay removed: “Pay now”');
    // The top of the list, although the other page was captured later.
    await shows('1 / 2');
    await picture('review');
    await scan('review');
    // Off until something is chosen, so that nothing covers the images.
    expect(await page.$$('[data-shown-area]')).toHaveLength(0);
    // The browser does the hit testing: a region must be reachable under the layers that lie on the image.
    const region = await page.waitForSelector('[data-region="0"]');
    const box = (await region!.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + Math.min(box.height / 2, 20));
    await page.waitForFunction(() => /Region 1 of \d+: /.test(document.body.innerText));
    // Marked at the same place on both images.
    expect(await page.$$('[data-shown-area]')).toHaveLength(2);
    await page.keyboard.press('n');
    await page.waitForFunction(() => /Region 2 of \d+: /.test(document.body.innerText));

    await page.keyboard.press('i');
    await shows('What changed on the page');
    await shows('a control or heading was removed (button#pay)');
    await press('p.note text changed from “Ships today” to “Ships never”');
    await page.waitForFunction(() => !/Region \d+ of/.test(document.body.innerText));
    const note = await page.$eval('[data-shown-area]', (el) => { const r = el.getBoundingClientRect(); return { h: r.height, w: r.width }; });
    expect(note.w).toBeGreaterThan(note.h);
    await picture('details');
    await scan('review details');
    await page.keyboard.press('i');
  });

  it('gathers the same component from several pages into one decision, and filters by severity', async () => {
    await go(`review?runId=${changed}`);
    await page.locator('button[aria-label="Filter and sort"]').click();
    const selects = await page.$$('select');
    for (const s of selects) if (await s.evaluate((el) => [...el.options].some((o) => o.value === 'component'))) await s.select('component');
    await page.keyboard.press('Escape');
    await page.waitForSelector('input[aria-label="Select all of header.site that can be promoted"]');
    await picture('by-component');
    await page.click('input[aria-label="Select all of header.site that can be promoted"]');
    await shows('applies to 2 selected');
    await scan('review by component');
    await page.locator('button[aria-label="Filter and sort"]').click();
    for (const s of await page.$$('select')) if (await s.evaluate((el) => [...el.options].some((o) => o.value === 'high'))) await s.select('high');
    await page.keyboard.press('Escape');
    await shows('Only High severity');
    expect(await page.$$('[data-capture]')).toHaveLength(2);
    await page.evaluate(() => localStorage.clear());
  });

  it('names what keeps an unstable page changing, with a selector to mask it', async () => {
    await go(`review?runId=${unstable}`);
    await shows('Most likely span.clock');
    await page.keyboard.press('i');
    await shows('What keeps changing');
    expect(await page.evaluate(() => document.body.innerText)).not.toContain('Promote this capture');
    expect(await page.$$eval('button', (b) => b.filter((x) => x.textContent === 'Copy selector').length)).toBe(1);
    await shows('Copy selector');
    await picture('unstable');
    await scan('unstable');
    await page.keyboard.press('i');
  });

  it('shows the failed step, the page at that moment and the timeline of a failed scenario', async () => {
    await go(`runs?id=${failed}`);
    await shows('In step 2: customJs');
    await shows('The page when it failed');
    await page.waitForFunction(() => [...document.querySelectorAll('table img')].some((i) => (i as HTMLImageElement).naturalWidth > 1));
    await page.locator('::-p-xpath(//summary[normalize-space()="Timeline"])').click();
    await page.waitForFunction(() => /step\s+1: navigate/.test((document.querySelector('ol[aria-label="Timeline"]') as HTMLElement | null)?.innerText ?? ''));
    await picture('failed');
    await scan('failed run');
  });

  it('shows the insights of a project', async () => {
    await go(`projects?id=${live.projectId}&tab=insights`);
    await shows('Unreliable checkpoints');
    await shows('header.site');
    await shows('span.clock');
    await picture('insights');
    await scan('insights');
  });

  it('sets a checkpoint aside, gives it limits of its own, and says so wherever its run is shown', async () => {
    await go(`review?runId=${changed}`);
    await shows('button#pay removed');
    const openSettings = async (on = page) => {
      await on.locator('button[aria-label="More actions"]').click();
      await on.locator('::-p-xpath(//*[@role="menuitem"][contains(normalize-space(), "Limits and setting aside")])').click();
      await shows('Allowed difference', on);
    };
    await openSettings();
    await picture('checkpoint');
    await scan('checkpoint settings');
    await page.locator('input[name="maxMismatchPct"]').fill('0.5');
    await press('Save limits');
    await shows('say why this checkpoint needs limits');
    await page.locator('input[name="limitsReason"]').fill('drawn differently');
    await press('Save limits');
    await shows('is compared with its own limits from the next run on');
    await openSettings();
    await shows('Set by');
    await page.locator('input[name="asideReason"]').fill('new header is coming');
    await page.locator('::-p-xpath(//form[@aria-label="Set aside"]//button[normalize-space()="Set aside"])').click();
    await shows('is set aside until');

    aside = (await live.run('shop')).id;
    await go(`runs?id=${aside}`);
    await shows('does not count in this run');
    await shows('new header is coming');
    await scan('run with a capture set aside');
    await picture('aside');
    await page.locator('section[aria-label="Set aside"] a').click();
    await shows('This capture does not count in its run');
    await go(`projects?id=${live.projectId}&tab=insights`);
    await shows('new header is coming');
    await scan('insights with a checkpoint set aside');
  });

  it('masks an element that never settles, and repeats only what failed', async () => {
    const id = (await live.run('clock')).id;
    await go(`runs?id=${id}`);
    await press('Retry failed');
    await shows('Before the retry: 1 scenario run');
    await page.waitForFunction(() => /finished on retry 1/.test(document.body.innerText), { timeout: 60_000 });
    await page.locator('::-p-xpath(//summary[contains(., "Before the retry")])').click();
    await picture('retried');
    await scan('retried run');
    retried = id;
    await page.locator('::-p-xpath(//a[normalize-space()="Open their captures"])').click();
    await shows('From before a retry of its run');
    await page.evaluate(() => localStorage.clear());

    await go(`review?runId=${id}`);
    await shows('Most likely span.clock');
    await page.keyboard.press('i');
    await press('Mask span.clock');
    await shows('Whatever is masked is no longer checked');
    await scan('mask question');
    await press('Mask it');
    await shows('Masked in "status" (script revision 1)');
    expect((await live.run('clock')).captures[0].status).toBe('missing_reference');
  });

  it('lets a scenario start with a step group', async () => {
    const made = await live.app.inject({ method: 'POST', url: `/api/projects/${live.projectId}/step-groups`, payload: { name: 'cookies', steps: [{ type: 'wait', ms: 50 }] } });
    expect(made.statusCode, made.body).toBeLessThan(300);
    await go(`projects?id=${live.projectId}`);
    await shows('shop');
    await page.locator('button[aria-label="More actions for shop"]').click();
    await page.locator('::-p-xpath(//*[@role="menuitem"][contains(normalize-space(), "Start with")])').click();
    await page.waitForSelector('[role="dialog"] select, dialog select');
    await scan('start with');
    await page.select('[role="dialog"] select, dialog select', 'cookies');
    await page.locator('button[form="start-with"]').click();
    await shows('starts with cookies');
    await picture('start-with');
    await scan('project with a start script');
    expect((await live.run('shop')).item.status).toBe('done');
  });

  it('works on a phone and a tablet, in the dark theme too', async () => {
    for (const width of [390, 820]) {
      const p = await open(width);
      await p.goto(base, { waitUntil: 'domcontentloaded' });
      await p.evaluate(() => localStorage.setItem('vr.theme', 'dark'));
      const capture = (await live.db.query(`SELECT id FROM captures WHERE run_id = $1 AND severity = 'high' ORDER BY created_at LIMIT 1`, [changed])).rows[0].id;
      await go(`review?runId=${changed}&capture=${capture}`, p);
      await shows('button#pay removed: “Pay now”', p);
      await scan(`${width} px review`, p);
      await press('more change', p);
      await shows('What changed on the page', p);
      await scan(`${width} px details`, p);
      await picture(`details-${width}`, p);
      await p.keyboard.press('Escape');
      await go(`review?runId=${changed}&capture=${capture}`, p);
      await p.locator('button[aria-label="More actions"]').click();
      await p.locator('::-p-xpath(//*[@role="menuitem"][contains(normalize-space(), "Limits and setting aside")])').click();
      await shows('Allowed difference', p);
      await scan(`${width} px checkpoint settings`, p);
      await picture(`checkpoint-${width}`, p);
      for (const [route, text] of [[`runs?id=${aside}`, 'does not count in this run'], [`runs?id=${retried}`, 'Before the retry']]) {
        await go(route, p);
        await shows(text, p);
        await scan(`${width} px ${text}`, p);
        await picture(`${text.slice(0, 6)}-${width}`, p);
      }
      for (const route of [`runs?id=${failed}`, `projects?id=${live.projectId}&tab=insights`]) {
        await go(route, p);
        await shows(route.startsWith('runs') ? 'The page when it failed' : 'Unreliable checkpoints', p);
        await scan(`${width} px ${route}`, p);
        await picture(`${route.slice(0, 4)}-${width}`, p);
      }
      await p.browserContext().close();
    }
  });

  it('shows everything about a failure on one page: cause, pictures, messages, and what is different from the last time', async () => {
    const item = (await live.db.query('SELECT id FROM run_items WHERE run_id = $1', [failed])).rows[0].id;
    for (const width of [1440, 390]) {
      const p = width === 1440 ? page : await open(width);
      await go(`diagnostics?item=${item}`, p);
      for (const text of ['no such product', 'In step 2', 'When it failed', 'has not worked before', 'Chrome/', 'running the script', 'HTML of the page']) await shows(text, p);
      await p.waitForFunction(() => [...document.images].filter((i) => i.src.includes('/thumb')).every((i) => i.complete && i.naturalWidth > 0));
      await scan(`${width} px diagnostics of a failure`, p);
      await picture(`diagnostics-${width}`, p);
      if (p !== page) await p.browserContext().close();
    }
  });

  it('shows the frames of a page that did not settle, with advice', async () => {
    const item = (await live.db.query('SELECT id FROM run_items WHERE run_id = $1', [unstable])).rows[0].id;
    await go(`diagnostics?item=${item}`);
    for (const text of ['Pages that did not settle', 'Earlier frame', 'Later frame', 'What differs', 'changes its text']) await shows(text);
    await scan('diagnostics of an unstable page');
    await picture('diagnostics-unstable');
  });

  it('follows a run while it goes on, also after the page was reloaded, without repeating or losing a line', async () => {
    const run = live.run('slow');
    let id = '';
    for (let i = 0; i < 100 && !id; i++) { id = (await live.db.query(`SELECT run_id FROM run_items WHERE status = 'running'`)).rows[0]?.run_id ?? ''; await new Promise((r) => setTimeout(r, 50)); }
    const monitor = await open(1440);
    await monitor.goto(`${base}/#/monitor`, { waitUntil: 'domcontentloaded' });
    await shows('1 of 1 slot in use', monitor);
    await shows('slow', monitor);
    await scan('monitor', monitor);
    await picture('monitor', monitor);
    await page.goto(`${base}/#/runs?id=${id}`, { waitUntil: 'domcontentloaded' });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await shows('live');
    await shows('nearly there');
    await scan('a run that goes on');
    await page.reload({ waitUntil: 'domcontentloaded' });
    await run;
    await shows('completed');
    const shown = await page.$$eval('[aria-label="Log lines"] li', (l) => l.map((x) => x.children[3]?.textContent ?? ''));
    expect(shown).toEqual((await live.db.query('SELECT text FROM run_events WHERE run_id = $1 ORDER BY seq', [id])).rows.map((r) => r.text));
    expect(shown.filter((x) => x.includes('nearly there'))).toHaveLength(1);
    await monitor.browserContext().close();
  });

  it('puts failures with the same cause together, in the run and over the runs of a project', async () => {
    const { id } = await createRun(live.db, {
      projectId: live.projectId, settings: withDefaults((await live.db.query('SELECT settings FROM projects WHERE id = $1', [live.projectId])).rows[0].settings), environment: 'test',
      scenarioIds: ['cart', 'search', 'broken'].map((n) => live.scenarios[n]), priority: 0, requestedBy: 'test', browserKey: 'live',
    });
    for (let i = 0; i < 600 && (await live.db.query('SELECT status FROM runs WHERE id = $1', [id])).rows[0].status !== 'completed'; i++) await new Promise((r) => setTimeout(r, 100));
    const { causes } = (await live.app.inject({ url: `/api/runs/${id}` })).json();
    expect(causes.map((c: { kind: string; items: string[] }) => [c.kind, c.items.length])).toEqual([['request', 2], ['error', 1]]);
    for (const width of [1440, 390]) {
      const p = width === 1440 ? page : await open(width);
      await go(`runs?id=${id}`, p);
      for (const text of ['Failures by cause', '2 scenario runs', 'The same request failed', '/api/stock', '1 other failure with a cause of its own']) await shows(text, p);
      await scan(`${width} px failures by cause`, p);
      await picture(`causes-${width}`, p);
      if (p !== page) await p.browserContext().close();
    }
    await go(`projects?id=${live.projectId}&tab=insights`);
    for (const text of ['Why scenarios failed', '/api/stock', 'cart, search', 'no such product']) await shows(text);
    await scan('insights with causes');
    await picture('insights-causes');
    await go(`runs?id=${failed}`);
    await shows('no such product');
    expect(await page.evaluate(() => document.body.innerText)).not.toContain('Failures by cause');
  });

  it('says on the Monitor page why a worker does not start', async () => {
    await live.pause();
    await live.db.query(`INSERT INTO workers (id, host, pid, slots, sandbox, stopped_at, problem) VALUES ('w-refused', 'w', 1, 0, 'none', now(), 'refusing to run scripts: no sandbox here')`);
    await go('monitor');
    await shows('The worker on w does not start: refusing to run scripts: no sandbox here');
    await scan('monitor with a worker that refuses');
    await live.db.query(`DELETE FROM workers WHERE id = 'w-refused'`);
    await live.resume();
  });

  it('does not overwrite the decision of somebody else, and shows it', async () => {
    const { captures: [c], id } = await live.run('slow');
    await go(`review?runId=${id}&capture=${c.id}`);
    await live.db.query(`UPDATE captures SET review_status = 'rejected', reviewed_by = 'somebody-else' WHERE id = $1`, [c.id]);
    await page.keyboard.press('a');
    await shows('somebody else decided meanwhile: somebody-else set it to "rejected"');
    expect((await live.db.query('SELECT review_status FROM captures WHERE id = $1', [c.id])).rows[0].review_status).toBe('rejected');
  });

  it('saves the conditions, the network list and the diagnostics settings of a project', async () => {
    await go(`projects?id=${live.projectId}&tab=settings`);
    await page.locator('textarea[name="readyHidden"]').fill('.spinner\n#overlay');
    await page.locator('input[name="limitNetwork"]').click();
    await page.locator('textarea[name="allowedHosts"]').fill('*.example.com');
    await page.locator('input[name="testDataPath"]').fill('/reset');
    await page.locator('textarea[name="testDataHeaders"]').fill('X-Key: ${KEY}');
    await page.locator('input[name="maxParallel"]').fill('2');
    await page.locator('[aria-label="Address of test"]').fill('https://192.168.1.5:8000');
    await page.locator('input[name="anyCertificate-0"]').click();
    await scan('the settings');
    await press('Save settings');
    await shows('Saved');
    const { settings } = (await live.db.query('SELECT settings FROM projects WHERE id = $1', [live.projectId])).rows[0];
    expect(settings).toMatchObject({
      environments: { test: { baseUrl: 'https://192.168.1.5:8000', ignoreCertificateErrors: true } },
      readiness: { waitForHidden: ['.spinner', '#overlay'] }, network: { mode: 'allowlist', allowedHosts: ['*.example.com'] },
      testData: { path: '/reset', method: 'POST', headers: { 'X-Key': '${KEY}' } }, maxParallel: 2, diagnostics: { stepScreenshots: 'on-failure', keepDays: 14 },
    });
    await page.locator('textarea[name="allowedHosts"]').fill('not a host');
    await press('Save settings');
    await shows('use a host name');
  });

  it('helps to set a project up: addresses, pages, sign-ins, and what is left to do', async () => {
    const site = live.app.server.address() as { port: number };
    const settings = (await live.db.query('SELECT settings FROM projects WHERE id = $1', [live.projectId])).rows[0].settings;
    // This server's own pages serve as a site that answers.
    const id = (await live.db.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id', ['Fresh', { ...settings, network: { mode: 'open', allowedHosts: [] }, testData: undefined, environments: { test: { baseUrl: `http://127.0.0.1:${site.port}` } },
      authProfiles: { staff: { kind: 'form', loginUrl: '/', usernameSelector: '#u', passwordSelector: '#p', username: 'u', passwordCipher: 'v1:a:b:c' } } }])).rows[0].id;
    await go(`projects?id=${id}`);
    await shows('Setup: 1 of 5 done');
    await press('Find pages');
    await shows('Found no other pages.');
    await scan('a new project');
    const phone = await open(390);
    await go(`projects?id=${id}`, phone);
    await shows('Setup: 1 of 5 done', phone);
    await scan('a new project on a phone', phone);
    await phone.browserContext().close();
    await press('Add a schedule');
    await page.waitForFunction(() => location.hash === '#/dashboard');
    await page.locator('::-p-xpath(//button[contains(., "No schedule")])').click();
    await shows('Add a schedule to run this project regularly');
    await go(`projects?id=${id}`);
    await shows('Setup: 1 of 5 done');
    await press('Hide');
    await page.waitForFunction(() => !document.body.innerText.includes('Setup: '));

    await go(`projects?id=${id}&tab=settings`);
    await press('Check address');
    await shows('The site opened');
    await page.locator('[aria-label="Address of test"]').fill(`http://localhost:${await freePort()}`);
    await page.waitForFunction(() => !document.body.innerText.includes('The site opened'));
    await press('Check address');
    await shows('This address means the machine or container');
    await page.locator('textarea[name="previewHosts"]').fill('*.preview.example.com');
    await scan('a checked address');
    await press('Save settings');
    await shows('Saved');
    expect((await live.db.query('SELECT settings FROM projects WHERE id = $1', [id])).rows[0].settings.previewHosts).toEqual(['*.preview.example.com']);

    await go(`projects?id=${id}&tab=access`);
    await shows('Check sign-in');
    await scan('sign-in profiles');
  });

  it('says what to do about a failure, on the run and in the diagnostics', async () => {
    const item = (await live.db.query('SELECT id FROM run_items WHERE run_id = $1 LIMIT 1', [failed])).rows[0].id;
    await live.db.query(`UPDATE run_items SET error = 'net::ERR_CERT_AUTHORITY_INVALID at https://shop.test/' WHERE id = $1`, [item]);
    for (const route of [`runs?id=${failed}`, `diagnostics?item=${item}`]) {
      await go(route);
      await shows('What to do: The certificate of shop.test is not trusted');
      await scan(route.split('?')[0]);
    }
  });

  it('had no accessibility problems, sideways scrolling or page errors along the way', () => {
    expect(problems.join('\n')).toBe('');
  });
});
