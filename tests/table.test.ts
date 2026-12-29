// A scenario with a table runs once per row: the table itself, what steps make of it, and real runs with a real browser.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withRow } from '../src/server/recorder/runner.js';
import { compileSteps, extractRunBody, readScript } from '../src/server/scripts/builder.js';
import { SDK_PACKAGE } from '../src/server/scripts/sdkPackage.js';
import { exportProject, importProject } from '../src/server/services/exchange.js';
import { promoteCaptures } from '../src/server/services/references.js';
import { runVerdict } from '../src/server/services/verdict.js';
import { ScenarioStepsSchema, specProblems, type Step } from '../src/shared/steps.js';
import { codeUsesRow, formatTable, parseTable, ScenarioTableSchema, splitKey, strictRow } from '../src/shared/table.js';
import { ensureClientBuilt, startLive, type Live } from './helpers/live.js';

const spec = (steps: unknown[]) => ScenarioStepsSchema.parse({ name: 'x', tags: [], viewports: ['small'], steps });
const problemsOf = (text: string) => { const r = ScenarioTableSchema.safeParse(parseTable(text)); return r.success ? [] : r.error.issues.map((i) => i.message); };

describe('table', () => {
  it('reads a spreadsheet, commas or semicolons, and writes what it reads back', () => {
    const t = { columns: ['name', 'title', 'tags'], rows: [['chess', 'Chess, "fast"', 'quick'], ['go', ' two\nlines', ''], ['ludo', '', 'a b']] };
    expect(parseTable(formatTable(t))).toEqual(t);
    expect(parseTable('\uFEFFname\ttitle\t\r\nchess\tChess, fast\t\r\n\r\ngo\t\t\r\n')).toEqual({ columns: ['name', 'title'], rows: [['chess', 'Chess, fast'], ['go', '']] });
    expect(parseTable('name;title\nchess;"a;b"')).toEqual({ columns: ['name', 'title'], rows: [['chess', 'a;b']] });
    expect(parseTable('name\nchess\ngo')).toEqual({ columns: ['name'], rows: [['chess'], ['go']] });
  });
  it('says what is wrong with a table', () => {
    expect(problemsOf('name,title\nchess,Chess')).toEqual([]);
    expect(problemsOf('name,my title\nchess,Chess').join()).toContain('"my title" cannot be the name of a column');
    expect(problemsOf('name\na.b').join()).toContain('"a.b" cannot name a row');
    expect(problemsOf('name\na\na').join()).toContain('two rows are named "a"');
    expect(problemsOf('name,name\na,b').join()).toContain('two columns');
    expect(problemsOf('name\na,b').join()).toContain('row 1 ("a") has 2 values for 1 columns');
    expect(problemsOf('name').join()).toContain('needs a row');
    expect(problemsOf(`name\n${Array.from({ length: 301 }, (_, i) => `r${i}`).join('\n')}`).join()).toContain('at most 300 rows');
  });
  it('knows which row a checkpoint belongs to', () => {
    const t = parseTable('name\nchess');
    expect(splitKey('chess.lobby.open', t)).toEqual({ row: 'chess', key: 'lobby.open' });
    expect(splitKey('go.lobby', t)).toEqual({ row: '', key: 'go.lobby' });
    expect(splitKey('chess.lobby', null)).toEqual({ row: '', key: 'chess.lobby' });
  });
  it('fails code that asks for a column that is not there', () => {
    const row = strictRow({ game: 'chess' });
    expect(row.game).toBe('chess');
    expect(JSON.stringify(row)).toBe('{"game":"chess"}');
    expect({ ...row }).toEqual({ game: 'chess' });
    expect(() => row.gmae).toThrow('the table has no column "gmae"');
    expect(() => strictRow(null).game).toThrow('does not have');
    expect([codeUsesRow('page.goto(row.path)'), codeUsesRow('const row = 1; row'), codeUsesRow('rows.length')]).toEqual([true, false, false]);
  });
});

describe('a hand-written script kept as one custom step', () => {
  /** Converts the script, compiles the step and runs it. Gives what it logged. */
  const runs = async (run: string, table: { columns: string[]; row: Record<string, string> } | null) => {
    const kept = extractRunBody(`import { defineScenario } from '${SDK_PACKAGE}';\nexport default defineScenario({\n  name: 'x',\n  ${run}\n});\n`);
    if (!('code' in kept)) throw new Error(kept.error);
    const compiled = compileSteps(spec([{ type: 'customJs', code: kept.code }]), SDK_PACKAGE, {}, table?.columns ?? null);
    const scenario = new Function(compiled.replace(/^import .*$/m, '').replace('export default defineScenario(', 'return (')) as () => { run: (c: unknown) => Promise<void> };
    const said: unknown[] = [];
    await scenario().run({ page: {}, capture: null, actions: {}, baseUrl: 'http://x', env: {}, viewport: { name: 'small' }, log: (m: unknown) => said.push(m), row: strictRow(table?.row ?? null) });
    return { said, compiled };
  };
  const chess = { columns: ['game'], row: { game: 'chess' } };

  it('runs without a table as it did before there were tables', async () => {
    const plain = await runs('async run(ctx) { ctx.log(ctx.baseUrl); }', null);
    expect(plain.said).toEqual(['http://x']);
    expect(plain.compiled).not.toMatch(/\brow\b/);
    // Its own variables may have that name.
    expect((await runs("async run(ctx) { ['a', 'b'].map((row) => ctx.log(row)); }", null)).said).toEqual(['a', 'b']);
    expect((await runs("async run({ log: say, baseUrl }) { const row = baseUrl; say(row); }", null)).said).toEqual(['http://x']);
  });

  it('gets the row where there is a table, however it asks for it', async () => {
    for (const run of ['async run(ctx) { ctx.log(ctx.row.game); }', 'async run({ log, row }) { log(row.game); }', 'async run({ log: say, row: r }) { say(r.game); }',
      'async run(ctx) { const row = ctx.row; ctx.log(row.game); }', 'async run(ctx) { const { row } = ctx; ctx.log(row.game); }']) {
      expect((await runs(run, chess)).said, run).toEqual(['chess']);
    }
  });
});

describe('steps', () => {
  const steps = [
    { type: 'navigate', url: '/g?x={{row.game}}' }, { type: 'click', selector: '#{{row.game}}' }, { type: 'type', selector: '#in', text: '{{row.title}}' },
    { type: 'waitForReady', waitFor: ['.{{row.game}}', '.a'] }, { type: 'capture', key: 'lobby', mask: ['[data-x="{{row.game}}"]'] },
  ];
  it('puts the row into addresses, selectors and texts', () => {
    const code = compileSteps(spec(steps), SDK_PACKAGE, {}, ['game', 'title']);
    expect(code).toContain('async run({ page, capture, actions, baseUrl, env, row })');
    expect(code).toContain('page.goto(`${baseUrl}/g?x=${row["game"]}`');
    expect(code).toContain('page.locator(`#${row["game"]}`).click()');
    expect(code).toContain('waitFor: [`.${row["game"]}`, ".a"]');
    expect(code).toContain('mask: [`[data-x="${row["game"]}"]`]');
    expect(readScript(code).mode).toBe('visual');
  });
  it('writes the same file as before for a scenario without a table', () => {
    const plain = spec([{ type: 'click', selector: 'a[href="${x}`"]' }, { type: 'customJs', code: 'for (const r of rows) log(row)' }, { type: 'capture', key: 'k', mask: ['.b'] }]);
    expect(compileSteps(plain, SDK_PACKAGE, {}, null)).toBe(compileSteps(plain, SDK_PACKAGE));
    expect(compileSteps(plain, SDK_PACKAGE)).toContain('page.locator("a[href=\\"${x}`\\"]").click()');
    expect(compileSteps(plain, SDK_PACKAGE)).toContain('async run({ page, capture, actions, baseUrl, env, viewport, log })');
    expect(compileSteps(plain, SDK_PACKAGE, {}, ['game'])).toContain('viewport, log, row })');
  });
  it('refuses a column that is not there, also inside a group and without a table', () => {
    const found = (list: unknown[], columns: string[] | null, groups: Record<string, Step[]> = {}) => Object.values(specProblems(spec(list), groups, columns).steps).flatMap((s) => Object.values(s!).flat());
    expect(found(steps, ['game', 'title'])).toEqual([]);
    expect(found(steps, ['game'])).toEqual(['the table has no column "title"']);
    expect(found([steps[1]], null)).toEqual(['{{row.game}} needs a table, which this scenario does not have']);
    expect(found([{ type: 'click', selector: '{{ row.game }}' }], ['game'])).toEqual(['write it as {{row.game}}']);
    expect(found([{ type: 'authenticate', profile: '{{row.game}}' }], ['game'])).toEqual(['{{row.game}} cannot be used here']);
    expect(() => found([{ type: 'capture', key: '{{row.game}}' }], ['game'])).toThrow('use letters');
    expect(found([{ type: 'useGroup', group: 'g' }], ['title'], { g: [spec([steps[1]]).steps[0]] })).toEqual(['group "g": the table has no column "game"']);
    expect(found([{ ...steps[1], disabled: true }], null)).toEqual([]);
    expect(() => compileSteps(spec(steps), SDK_PACKAGE, {}, null)).toThrow('needs a table');
  });
  it('does the same in the step debugger', () => {
    const [, click] = spec(steps).steps;
    expect(withRow(click, { game: 'chess' })).toMatchObject({ selector: '#chess' });
    expect(() => withRow(click, { title: 'x' })).toThrow('no column "game"');
    expect(() => withRow(click, undefined)).toThrow('needs a table');
  });
});

describe('runs', () => {
  let live: Live;
  let url: string;
  let games: string;
  const broken = new Set<string>();
  const NAMES = Array.from({ length: 20 }, (_, i) => `g${String(i + 1).padStart(2, '0')}`);
  const table = (names: string[]) => ({ columns: ['name', 'game', 'tags'], rows: names.map((n) => [n, `Game ${n}`, ['g02', 'g05'].includes(n) ? 'quick, daily' : '']) });

  const call = async (method: string, address: string, payload?: unknown) => {
    const r = await live.app.inject({ method: method as 'POST', url: address, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: r.statusCode, body: r.json() };
  };
  const over = async (id: string) => {
    const end = Date.now() + 240_000;
    while ((await live.db.query('SELECT status FROM runs WHERE id = $1', [id])).rows[0].status !== 'completed') {
      if (Date.now() > end) throw new Error('the run did not finish');
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const start = async (body: Record<string, unknown> = {}) => {
    const r = await call('POST', `/api/projects/${live.projectId}/runs`, { environment: 'test', scenarioIds: [games], ...body });
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    await over(r.body.id);
    return r.body as { id: string; items: number };
  };
  const captured = async (id: string) => (await live.db.query<{ key: string; status: string }>(
    'SELECT d.key, c.status FROM captures c JOIN capture_definitions d ON d.id = c.capture_definition_id WHERE c.run_id = $1 AND NOT c.superseded ORDER BY d.key', [id])).rows;
  const approve = async (id: string) => {
    const caps = (await live.db.query(`SELECT id, reference_revision FROM captures WHERE run_id = $1 AND status = 'missing_reference' AND NOT superseded`, [id])).rows;
    await promoteCaptures(live.db, { items: caps.map((c) => ({ captureId: c.id, expectedRevision: c.reference_revision })), reviewer: 'r', comment: '' });
  };
  const steps = (key = 'lobby') => ({ name: 'games', tags: [], viewports: ['small'], steps: [
    { type: 'navigate', url: '/?game={{row.name}}' }, { type: 'assertText', selector: '#t-{{row.name}}', text: '{{row.game}}' }, { type: 'capture', key, fullPage: false, mask: [] }] });

  beforeAll(async () => {
    // Before the server starts, which lists the files of the interface then.
    await ensureClientBuilt();
    live = await startLive({
      site: (req, res) => {
        const game = new URL(req.url!, 'http://x').searchParams.get('game') ?? '';
        res.setHeader('content-type', 'text/html');
        res.end(`<body style="margin:0"><h1 id="t-${game}">${broken.has(game) ? 'Sorry' : `Game ${game}`}</h1><div style="height:40px;width:${10 + Number(game.slice(1)) * 5}px;background:#00c"></div>`);
      },
      scripts: { games: compileSteps(spec([{ type: 'navigate', url: '/' }, { type: 'capture', key: 'lobby' }]), SDK_PACKAGE), about: compileSteps(spec([{ type: 'navigate', url: '/' }, { type: 'capture', key: 'about' }]), SDK_PACKAGE) },
    });
    games = live.scenarios.games;
    url = await live.app.listen({ port: 0, host: '127.0.0.1' });
  });
  afterAll(async () => { await live?.stop(); });

  it('saves a table only when the steps can use it, and steps only when the table can', async () => {
    expect((await call('PUT', `/api/scenarios/${games}/steps`, { spec: steps() })).status).toBe(400);
    expect((await call('PUT', `/api/scenarios/${games}/table`, { table: { columns: ['name'], rows: [['a.b']] } })).status).toBe(400);
    expect((await call('PUT', `/api/scenarios/${games}/table`, { table: table(NAMES) })).body).toMatchObject({ revision: null });
    expect((await call('PUT', `/api/scenarios/${games}/steps`, { spec: steps() })).status).toBe(200);
    const without = await call('PUT', `/api/scenarios/${games}/table`, { table: { columns: ['name'], rows: [['g01']] } });
    expect(without).toMatchObject({ status: 400, body: { message: expect.stringContaining('step 2: the table has no column "game"') } });
    expect((await call('PUT', `/api/scenarios/${games}/table`, { table: null })).status).toBe(400);
    expect((await call('GET', `/api/scenarios/${games}/script`)).body.table.rows).toHaveLength(20);
    const listed = (await call('GET', `/api/projects/${live.projectId}`)).body.scenarios;
    expect(listed.find((s: any) => s.name === 'games')).toMatchObject({ rows: 20, row_tags: ['daily', 'quick'] });
    expect(listed.find((s: any) => s.name === 'about')).toMatchObject({ rows: null, row_tags: [] });
    expect(listed.every((s: any) => !('data' in s))).toBe(true);
  });

  let first: string;
  it('runs every row by itself: one that fails leaves 19 results, and only that one is repeated', async () => {
    broken.add('g07');
    const run = await start();
    first = run.id;
    expect(run.items).toBe(20);
    expect(await captured(run.id)).toEqual(NAMES.filter((n) => n !== 'g07').map((n) => ({ key: `${n}.lobby`, status: 'missing_reference' })));
    const verdict = (await runVerdict(live.db, run.id))!;
    expect(verdict.failedItems).toEqual([{ scenario: 'games / g07', viewport: 'small', status: 'script_failure', error: expect.stringContaining('Game g07') }]);
    broken.clear();
    expect((await call('POST', `/api/runs/${run.id}/retry`, {})).body).toEqual({ items: 1 });
    await over(run.id);
    expect(await captured(run.id)).toHaveLength(20);
    expect((await runVerdict(live.db, run.id))!.passedOnRetry).toEqual([]);
    const items = (await call('GET', `/api/runs/${run.id}`)).body.items;
    expect(items.filter((i: any) => i.superseded).map((i: any) => i.row_key)).toEqual(['g07']);
    // The last time this row worked, not the scenario.
    await approve(run.id);
    broken.add('g07');
    const bad = await start({ tags: undefined });
    broken.clear();
    const detail = (await call('GET', `/api/runs/${bad.id}`)).body;
    expect(detail.captureCounts).toEqual({ passed: 19 });
    const failed = detail.items.find((i: any) => i.row_key === 'g07');
    const good = (await call('GET', `/api/run-items/${failed.id}/diagnostics`)).body.lastGood;
    expect((await call('GET', `/api/run-items/${good.itemId}/diagnostics`)).body.row_key).toBe('g07');
  });

  it('takes only the rows with a tag, and expects nothing of the others', async () => {
    const run = await start({ tags: ['quick'], scenarioIds: undefined });
    expect(run.items).toBe(2);
    expect((await runVerdict(live.db, run.id))).toMatchObject({ verdict: 'pass', missingReferences: [], captureCounts: { passed: 2 } });
    // A tag of the scenario itself still means all of it.
    await live.db.query(`UPDATE scenarios SET tags = '{all}' WHERE id = $1`, [games]);
    await live.pause();
    const all = await call('POST', `/api/projects/${live.projectId}/runs`, { environment: 'test', tags: ['all', 'quick'] });
    expect(all.body.items).toBe(20);
    expect((await call('POST', `/api/projects/${live.projectId}/runs`, { environment: 'test', tags: ['none'] })).status).toBe(400);
    await call('POST', `/api/runs/${all.body.id}/cancel`, {});
    await live.db.query(`UPDATE scenarios SET tags = '{}' WHERE id = $1`, [games]);
    await live.resume();
  });

  it('reports a row that was taken out until its page is retired, and does not start it any more', async () => {
    expect((await call('PUT', `/api/scenarios/${games}/table`, { table: table(['g01', 'g02', 'g05']) })).status).toBe(200);
    const quick = await start({ tags: ['quick'] });
    expect((await runVerdict(live.db, quick.id))!.verdict).toBe('pass');
    const run = await start();
    const missing = (await runVerdict(live.db, run.id))!.missingReferences;
    expect(missing).toHaveLength(17);
    expect(missing.map((m) => m.key)).toContain('g07.lobby');
    await call('POST', '/api/references/retirement', { headIds: missing.map((m) => m.headId), retired: true, runId: run.id });
    expect((await runVerdict(live.db, run.id))!.verdict).toBe('pass');
  });

  it('renames a checkpoint for every row, from the steps and from the library', async () => {
    const key = async () => (await live.db.query<{ key: string }>('SELECT key FROM capture_definitions WHERE scenario_id = $1 ORDER BY key', [games])).rows.map((r) => r.key);
    expect((await call('PUT', `/api/scenarios/${games}/steps`, { spec: steps('hall'), renames: [{ from: 'lobby', to: 'hall' }] })).status).toBe(200);
    expect((await key()).filter((k) => k.endsWith('.hall'))).toHaveLength(20);
    const head = (await call('GET', `/api/references?scenarioId=${games}`)).body.find((h: any) => h.key === 'g02.hall');
    expect(head.row_key).toBe('g02');
    expect((await call('POST', `/api/references/${head.id}/rename`, { key: 'g02.room' })).body).toMatchObject({ key: 'g02.room', revision: expect.any(Number) });
    expect((await key()).filter((k) => k.endsWith('.room'))).toHaveLength(20);
    expect((await call('GET', `/api/scenarios/${games}/script`)).body.spec.steps[2].key).toBe('room');
    expect((await runVerdict(live.db, (await start()).id))!).toMatchObject({ verdict: 'pass', captureCounts: { passed: 3 } });
  });

  it('gives code the row, and gives each of two runs at once its own items', async () => {
    const code = `import { defineScenario } from '@visual-regression/sdk';\nexport default defineScenario({ name: 'x', run: async ({ page, capture, baseUrl, row, log }) => {
      await page.goto(baseUrl + '/?game=' + row.name); log(JSON.stringify(row)); await capture('room'); if (row.name === 'g05') await page.type('#x', row.titel); } });\n`;
    const before = (await call('GET', `/api/scenarios/${games}/script`)).body.content;
    await call('PUT', `/api/scenarios/${games}/script`, { content: code });
    const [a, b] = await Promise.all([start(), start()]);
    for (const run of [a, b]) {
      expect(await captured(run.id)).toEqual(['g01', 'g02', 'g05'].map((n) => ({ key: `${n}.room`, status: 'passed' })));
      expect((await runVerdict(live.db, run.id))!.failedItems).toMatchObject([{ scenario: 'games / g05', error: expect.stringContaining('the table has no column "titel"') }]);
    }
    await call('PUT', `/api/scenarios/${games}/script`, { content: before });
  });

  it('says so when a row disappears while it waits', async () => {
    await live.pause();
    const { body } = await call('POST', `/api/projects/${live.projectId}/runs`, { environment: 'test', scenarioIds: [games] });
    await call('PUT', `/api/scenarios/${games}/table`, { table: table(['g01', 'g02']) });
    await live.resume();
    await over(body.id);
    expect((await runVerdict(live.db, body.id))!.failedItems).toMatchObject([{ scenario: 'games / g05', error: expect.stringContaining('no longer has the row "g05"') }]);
  });

  it('goes along when a project is exported and imported', async () => {
    const bundle = (await exportProject(live.db, live.store, live.config, live.projectId))!;
    const scenarios = bundle.scenarios.map((s) => ({ ...s, scriptPath: `copy-${s.scriptPath}` }));
    const copy = await importProject(live.db, live.store, live.config, JSON.parse(JSON.stringify({ ...bundle, scenarios, project: { ...bundle.project, name: 'Copy' } })), 'r');
    const row = (await live.db.query(`SELECT data FROM scenarios WHERE project_id = $1 AND name = 'games'`, [copy.id])).rows[0];
    expect(row.data).toEqual(table(['g01', 'g02']));
  });

  describe('in the browser', () => {
    let browser: Browser;
    let page: Page;
    let axe: string;
    const press = (text: string, within = 'body') => page.waitForFunction((t, w) => {
      const b = [...document.querySelectorAll<HTMLButtonElement>(`${w} button, ${w} [role="menuitem"]`)].find((x) => x.textContent?.trim() === t && !x.disabled);
      if (!b) return false;
      b.click();
      return true;
    }, { timeout: 15_000 }, text, within);
    const shows = (text: string) => page.waitForFunction((t) => document.body.innerText.includes(t), { timeout: 15_000 }, text);
    const accessible = async (width: number) => {
      await page.setViewport({ width, height: 900 });
      await page.evaluate(axe);
      const found = await page.evaluate(async () => (await (window as any).axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] })).violations.map((v: any) => `${v.id}: ${v.nodes[0].html}`));
      expect(found).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    };
    beforeAll(async () => {
      axe = await readFile(path.resolve('node_modules/axe-core/axe.min.js'), 'utf8');
      browser = await puppeteer.launch({ args: ['--no-sandbox'] });
      page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
    });
    afterAll(async () => { await browser?.close(); });

    it('adds a table, shows mistakes at once and names the rows of a run', async () => {
      await page.goto(`${url}/#/projects?id=${live.projectId}`, { waitUntil: 'domcontentloaded' });
      await shows('2 rows');
      await page.click('button[aria-label="More actions for about"]');
      await press('Table…');
      await page.waitForSelector('[role="dialog"] textarea');
      const type = async (text: string) => {
        await page.$eval('[role="dialog"] textarea', (el) => { (el as HTMLTextAreaElement).focus(); (el as HTMLTextAreaElement).select(); });
        await page.keyboard.sendCharacter(text);
      };
      await type('name,title\na.b,One');
      await shows('"a.b" cannot name a row');
      await type('name,title,tags\none,One,quick\ntwo,Two,');
      await shows('Runs for a tag take only its rows: quick.');
      for (const width of [1440, 820, 390]) await accessible(width);
      await page.setViewport({ width: 1440, height: 900 });
      await press('Save table');
      await shows('"about" now runs for 2 rows.');
      await page.goto(`${url}/#/runs?id=${first}`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => document.querySelectorAll('table tbody tr').length >= 20, { timeout: 15_000 });
      await shows('g07');
      await accessible(1440);
    });

    it('opens the step debugger for a row, and marks a column that is not there', async () => {
      await page.goto(`${url}/#/projects?id=${live.projectId}&scenario=${games}`, { waitUntil: 'domcontentloaded' });
      await shows('Runs for 2 rows');
      await press('Debug');
      await page.waitForSelector('[role="dialog"] select');
      const rows = await page.$$eval('[role="dialog"] select', (all) => all.map((s) => [...(s as HTMLSelectElement).options].map((o) => o.value)));
      expect(rows).toContainEqual(['g01', 'g02']);
    });
  });
});
