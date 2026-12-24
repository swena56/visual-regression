// A step group that runs before a scenario: real scripts, browser and database.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileSteps } from '../src/server/scripts/builder.js';
import { ScenarioStepsSchema } from '../src/shared/steps.js';
import { startLive, type Live } from './helpers/live.js';

process.env.SECRET_KEY ??= 'start-test-secret-key';
let live: Live;
const PAGE = `<body style="margin:0"><h1>Shop</h1><p id="who"></p><div id="banner">Cookies? <button id="ok">OK</button></div><script>
  const seen = () => { document.getElementById('banner').hidden = localStorage.ok === '1'; };
  document.getElementById('ok').onclick = () => { localStorage.ok = '1'; seen(); }; seen();
  document.getElementById('who').textContent = document.cookie;</script>`;
const steps = (list: unknown[]) => compileSteps(ScenarioStepsSchema.parse({ name: 'x', viewports: ['small'], steps: list }), '@visual-regression/sdk');
const code = (body: string) => `import { defineScenario } from '@visual-regression/sdk';\nexport default defineScenario({ name: 'x', run: async ({ page, capture, log, baseUrl }) => {\n${body}\n} });\n`;
const LOOK = `await page.goto(baseUrl + '/'); log('banner ' + await page.$eval('#banner', (e) => e.hidden) + ', ' + await page.$eval('#who', (e) => e.textContent)); await capture('home');`;

beforeAll(async () => {
  live = await startLive({
    site: (_req, res) => { res.setHeader('content-type', 'text/html'); res.end(PAGE); },
    scripts: {
      built: steps([{ type: 'navigate', url: '/' }, { type: 'customJs', code: `log('banner ' + await page.$eval('#banner', (e) => e.hidden));` }, { type: 'capture', key: 'home' }]),
      written: code(LOOK),
      stays: code(`log('at ' + page.url()); await capture('left-open');`),
      fails: code(`throw new Error('own failure');`),
    },
  });
  await group('accept', [{ type: 'navigate', url: '/' }, { type: 'click', selector: '#ok' }, { type: 'customJs', code: `await page.setCookie({ name: 'region', value: 'eu', url: baseUrl });` }]);
});
afterAll(async () => { await live?.stop(); });

const call = async (method: string, url: string, payload?: unknown) => {
  const r = await live.app.inject({ method: method as 'POST', url, ...(payload === undefined ? {} : { payload: payload as object }) });
  return { status: r.statusCode, body: r.json() };
};
const group = (name: string, list: unknown[]) => call('POST', `/api/projects/${live.projectId}/step-groups`, { name, steps: list });
const startWith = (scenario: string, startGroup: string | null) => call('PATCH', `/api/scenarios/${live.scenarios[scenario]}`, { startGroup });
const revision = (r: { captures: any[] }) => r.captures[0].stability.scriptRevision;

describe('starting a scenario with a step group', () => {
  it('runs it first in the same page, for builder and hand-written scenarios, and counts as part of what ran', async () => {
    const before = await live.run('written');
    expect(before.item.diagnostics.logs).toContain('banner false, ');
    for (const name of ['built', 'written']) expect((await startWith(name, 'accept')).body.start_group).toBe('accept');

    const after = await live.run('written');
    expect(after.item).toMatchObject({ status: 'done', error: null });
    expect(after.item.diagnostics.logs).toContain('banner true, region=eu');
    expect(revision(after)).not.toBe(revision(before));

    const built = await live.run('built');
    expect(built.item.diagnostics.logs).toContain('banner true');
    expect(built.item.diagnostics.events.filter((e: any) => e.kind === 'step').map((e: any) => e.text))
      .toEqual(['start 1: navigate', 'start 2: click', 'start 3: customJs', '1: navigate', '2: customJs', '3: capture']);

    await group('accept', [{ type: 'navigate', url: '/' }, { type: 'click', selector: '#ok' }]);
    const changed = await live.run('written');
    expect(changed.item.diagnostics.logs).toContain('banner true, ');
    expect(revision(changed)).not.toBe(revision(after));
    await startWith('written', null);
    expect(revision(await live.run('written'))).toBe(revision(before));
  });

  it('lets the scenario go on from the page it left open', async () => {
    await startWith('stays', 'accept');
    const r = await live.run('stays');
    expect(r.item).toMatchObject({ status: 'done', error: null });
    expect(r.item.diagnostics.logs[0]).toMatch(/^at http.*\/$/);
  });

  it('names the group and the step when it fails, and not when the scenario itself fails', async () => {
    await group('broken', [{ type: 'navigate', url: '/' }, { type: 'customJs', code: `await page.click('#absent');` }]);
    await startWith('fails', 'broken');
    const bad = (await live.run('fails')).item;
    expect(bad).toMatchObject({ status: 'script_failure', error: expect.stringMatching(/^start script "broken": /) });
    expect(bad.diagnostics.failedAt).toMatchObject({ step: 'start 2: customJs', source: `await page.click('#absent');` });
    expect(bad.failure_sha256).toMatch(/^[0-9a-f]{64}$/);

    await startWith('fails', 'accept');
    const own = (await live.run('fails')).item;
    expect(own.error).toBe('own failure');
    expect(own.diagnostics.failedAt).toMatchObject({ source: `throw new Error('own failure');` });
    expect(own.diagnostics.failedAt.step).toBeUndefined();
  });

  it('takes no captures, whether from a step or from code', async () => {
    await group('captures', [{ type: 'capture', key: 'x' }]);
    expect(await startWith('fails', 'captures')).toMatchObject({ status: 400, body: { message: expect.stringContaining('takes captures') } });
    expect(await startWith('fails', 'nowhere')).toMatchObject({ status: 400, body: { message: 'there is no step group named "nowhere"' } });
    expect((await startWith('fails', 'constructor')).status).toBe(400);
    expect(await group('accept', [{ type: 'capture', key: 'x' }])).toMatchObject({ status: 400, body: { message: expect.stringContaining('so it cannot take captures') } });

    await group('sneaky', [{ type: 'navigate', url: '/' }, { type: 'customJs', code: `await capture('x').catch(() => {}); await capture('x');` }]);
    await startWith('fails', 'sneaky');
    const r = await live.run('fails');
    expect(r.item.error).toBe('start script "sneaky": a start script cannot take captures; take them in the scenario');
    expect(r.captures).toHaveLength(0);
  });

  it('cannot be deleted while a scenario starts with it', async () => {
    const del = () => call('DELETE', `/api/projects/${live.projectId}/step-groups/sneaky`);
    expect(await del()).toMatchObject({ status: 400, body: { message: expect.stringContaining('fails starts with the group "sneaky"') } });
    await startWith('fails', null);
    expect((await del()).status).toBe(200);
  });

  it('runs before recording and debugging without becoming part of the steps', async () => {
    const open = (extra: object) => call('POST', '/api/recorder/sessions', { projectId: live.projectId, environment: 'test', viewport: 'small', ...extra });
    const hidden = { type: 'waitForState', expression: `document.getElementById('banner').hidden`, timeoutMs: 1000 };
    const debug = (await open({ startGroup: 'accept', steps: [hidden] })).body;
    expect(debug.steps).toHaveLength(1);
    expect((await call('POST', `/api/recorder/sessions/${debug.id}/next`, {})).body).toMatchObject({ ok: true, index: 0 });
    await call('DELETE', `/api/recorder/sessions/${debug.id}`);

    const rec = (await open({ startGroup: 'accept', startPath: '/' })).body;
    expect(rec.steps.map((s: any) => s.type)).toEqual(['navigate', 'waitForReady']);
    expect((await call('POST', `/api/recorder/sessions/${rec.id}/test`, { step: hidden })).body).toMatchObject({ ok: true });
    await call('DELETE', `/api/recorder/sessions/${rec.id}`);

    expect(await open({ startGroup: 'broken' })).toMatchObject({ status: 400, body: { message: expect.stringContaining('the start script failed') } });
  });

  it('is offered for added pages and survives export and import', async () => {
    const added = await call('POST', `/api/projects/${live.projectId}/pages`, { pages: [{ path: '/extra' }], viewports: ['small'], environment: 'test', startGroup: 'accept' });
    expect(added.status).toBe(201);
    const id = added.body.created[0].id;
    const row = (await live.db.query('SELECT start_group, script_path FROM scenarios WHERE id = $1', [id])).rows[0];
    expect(row.start_group).toBe('accept');
    expect(await readFile(path.join(live.config.scriptsDir, row.script_path), 'utf8')).not.toContain('#ok');

    const bundle = (await call('GET', `/api/projects/${live.projectId}/export`)).body;
    bundle.project.name = 'Copy';
    for (const s of bundle.scenarios) s.scriptPath = `copy/${s.scriptPath}`;
    const copy = await call('POST', '/api/projects/import', bundle);
    expect(copy.status).toBe(201);
    const names = (await live.db.query('SELECT name, start_group FROM scenarios WHERE project_id = $1 ORDER BY name', [copy.body.id])).rows;
    expect(names).toContainEqual({ name: 'stays', start_group: 'accept' });

    bundle.project.name = 'Broken copy';
    bundle.scenarios[0].startGroup = 'missing';
    expect(await call('POST', '/api/projects/import', bundle)).toMatchObject({ status: 400 });
  });
});
