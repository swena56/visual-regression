// What a run records about the page behind each screenshot, and what it makes of it: real scripts, browser and database.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { compileSteps } from '../src/server/scripts/builder.js';
import { encryptSecret } from '../src/server/security/secrets.js';
import { promoteCaptures } from '../src/server/services/references.js';
import { applyRetention } from '../src/server/services/retention.js';
import { runVerdict } from '../src/server/services/verdict.js';
import { ScenarioStepsSchema } from '../src/shared/steps.js';
import { startLive, type Live } from './helpers/live.js';

process.env.SECRET_KEY ??= 'explain-test-secret-key';
let live: Live;
const run = (name: string) => live.run(name);
/** What the site serves: the shop as it was, or with an unintended change. */
let broken = false;

const SHOP = () => `<style>body{margin:0;font:16px sans-serif} header{background:#eee;padding:10px} .row{height:40px}</style>
<header class="site"><h1>Shop</h1>${broken ? '' : '<button id="pay">Pay now</button>'}</header>
<p class="note" style="color:${broken ? 'rgb(200, 0, 0)' : 'rgb(0, 0, 0)'}">Ships ${broken ? 'never' : 'today'}</p>
<p class="customer">customer hunter2-very-secret</p>
<div class="row">one</div><div class="row">two</div>
<input id="field"><script>document.getElementById('field').value = 'typed-by-user'</script>`;
const CLOCK = `<body style="margin:0"><h1>Status</h1><p>All <span class="clock">0</span></p><script>setInterval(() => { document.querySelector('.clock').textContent = performance.now(); }, 5)</script>`;
const NOISY = `<body><h1>Form</h1><script>console.error('login failed for pass-w0rd at /cb?token=abc123'); fetch('/missing?api_key=zzz999');</script>`;

const steps = (list: unknown[], name: string) => compileSteps(ScenarioStepsSchema.parse({ name, viewports: ['small'], steps: list }), '@visual-regression/sdk');
const code = (body: string) => `import { defineScenario } from '@visual-regression/sdk';\nexport default defineScenario({ name: 'x', run: async ({ page, capture, actions, env, baseUrl }) => {\n${body}\n} });\n`;

beforeAll(async () => {
  live = await startLive({
    site: (req, res) => {
      const url = new URL(req.url!, 'http://x');
      if (url.pathname === '/missing') { res.statusCode = 404; res.end('no'); return; }
      res.setHeader('content-type', 'text/html');
      res.end(url.pathname === '/clock' ? CLOCK : url.pathname === '/noisy' ? NOISY : SHOP());
    },
    settings: {
      retentionDays: 1, secretEnv: { NAME: encryptSecret('hunter2-very-secret') },
      authProfiles: { admin: { kind: 'form', loginUrl: '/noisy', usernameSelector: '#u', passwordSelector: '#p', username: 'u', passwordCipher: encryptSecret('pass-w0rd') } },
    },
    scripts: {
      shop: steps([{ type: 'navigate', url: '/' }, { type: 'capture', key: 'front', fullPage: true }], 'shop'),
      clock: code(`await page.goto(baseUrl + '/clock'); await capture('status');`),
      fails: steps([{ type: 'navigate', url: '/noisy' }, { type: 'wait', ms: 200, note: 'settle' }, { type: 'customJs', code: `// the button is gone\nawait page.click('#absent');` }], 'fails'),
      login: code(`await page.goto(baseUrl + '/noisy');\nawait actions.login('admin').catch(() => undefined);\nawait new Promise((r) => setTimeout(r, 200));\nthrow new Error('gave up on pass-w0rd');`),
    },
  });
});
afterAll(async () => { await live?.stop(); });

const get = async (url: string) => { const r = await live.app.inject({ url }); return { status: r.statusCode, body: r.headers['content-type']?.toString().includes('json') ? r.json() : r.rawPayload }; };

describe('what a run records about the page', () => {
  it('explains a change by the elements behind it, rates it, and leaves the result to the pixels', async () => {
    broken = false;
    const first = (await run('shop')).captures[0];
    expect(first).toMatchObject({ status: 'missing_reference', severity: null, explanation: null });
    expect(first.snapshot_sha256).toMatch(/^[0-9a-f]{64}$/);
    await promoteCaptures(live.db, { items: [{ captureId: first.id, expectedRevision: 0 }], reviewer: 'r', comment: '' });
    expect((await run('shop')).captures[0]).toMatchObject({ status: 'passed', severity: null });

    broken = true;
    const { id, captures: [c] } = await run('shop');
    expect(c).toMatchObject({ status: 'visual_change', severity: 'high', component: 'header.site' });
    const changes = c.explanation.changes.map((x: any) => `${x.kind} ${x.element}: ${x.detail}`);
    expect(changes[0]).toBe('removed button#pay: removed: “Pay now”');
    expect(changes).toContain('text p.note: text changed from “Ships today” to “Ships never”');
    expect(changes).toContain('style p.note: color rgb(0, 0, 0) → rgb(200, 0, 0)');
    // What neither changed nor moved on its own is not mentioned.
    expect(changes.join()).not.toMatch(/body|html/);
    expect(c.explanation.regions).toHaveLength(c.regions.length);

    expect((await runVerdict(live.db, id))!.changes).toMatchObject([{ scenario: 'shop', key: 'front', severity: 'high', summary: 'button#pay: removed: “Pay now”' }]);
    expect((await get(`/api/captures?runId=${id}&severity=high`)).body).toMatchObject({ total: 1, items: [{ id: c.id, severity: 'high', component: 'header.site', change_element: 'button#pay' }] });
    expect((await get(`/api/captures?runId=${id}&severity=low`)).body.total).toBe(0);
  });

  it('says nothing about a reference without a recorded page, until a run matches it', async () => {
    await live.db.query('UPDATE captures SET snapshot_sha256 = NULL');
    broken = true;
    expect((await run('shop')).captures[0]).toMatchObject({ status: 'visual_change', severity: null, explanation: null });
    broken = false;
    expect((await run('shop')).captures[0].status).toBe('passed');
    broken = true;
    expect((await run('shop')).captures[0]).toMatchObject({ status: 'visual_change', severity: 'high' });
  });

  it('never stores what was typed into a field or a secret, and does not serve recorded pages as images', async () => {
    const { gunzipSync } = await import('node:zlib');
    const sha = (await live.db.query('SELECT snapshot_sha256 AS s FROM captures WHERE snapshot_sha256 IS NOT NULL LIMIT 1')).rows[0].s;
    const text = gunzipSync(await live.store.read(sha)).toString();
    expect(text).toContain('customer [secret]');
    expect(text).not.toMatch(/hunter2|typed-by-user/);
    expect((await get(`/api/artifacts/${sha}`)).status).toBe(404);
  });

  it('names the element that keeps a page from settling', async () => {
    const [c] = (await run('clock')).captures;
    expect(c.status).toBe('unstable');
    expect(c.stability.elements).toMatchObject([{ element: 'span.clock', selector: 'span.clock', cause: expect.stringMatching(/^its text changed/) }]);
  });

  it('shows where a script failed, what led up to it and what the page looked like', async () => {
    const { item, id } = await run('fails');
    expect(item.status).toBe('script_failure');
    expect(item.diagnostics.failedAt).toMatchObject({ step: '3: customJs', source: `await page.click('#absent');` });
    const events = item.diagnostics.events.map((e: any) => `${e.kind} ${e.text}`);
    expect(events.filter((e: string) => e.startsWith('step'))).toEqual(['step 1: navigate', 'step 2: wait - settle', 'step 3: customJs']);
    expect(events).toEqual(expect.arrayContaining([expect.stringMatching(/^navigate http.*\/noisy$/), expect.stringMatching(/^request GET .*\/missing\?api_key=\[redacted\] 404$/)]));
    expect(item.diagnostics.events.map((e: any) => e.at)).toEqual([...item.diagnostics.events.map((e: any) => e.at)].sort((a: number, b: number) => a - b));
    const [shown] = (await get(`/api/runs/${id}`)).body.items;
    expect((await get(`/api/artifacts/${shown.failure_sha256}`)).body.subarray(1, 4).toString()).toBe('PNG');
  });

  it('keeps sign-in passwords and tokens out of errors, messages and requests', async () => {
    const { item } = await run('login');
    expect(item.error).toBe('gave up on [secret]');
    expect(item.diagnostics.failedAt.line).toBeGreaterThan(3);
    expect(item.diagnostics.consoleErrors).toContain('login failed for [secret] at /cb?token=[redacted]');
    expect(JSON.stringify(item.diagnostics)).not.toMatch(/pass-w0rd|abc123|zzz999/);
  });

  it('cleans up recorded pages and failure screenshots with their runs, but keeps what the reference needs', async () => {
    const failure = (await live.db.query('SELECT failure_sha256 AS s FROM run_items WHERE failure_sha256 IS NOT NULL LIMIT 1')).rows[0].s;
    await live.db.query(`UPDATE runs SET finished_at = now() - interval '3 days'`);
    await live.db.query(`UPDATE artifacts SET created_at = now() - interval '3 days'`);
    await applyRetention(live.db, live.store, 'test');
    expect(await live.store.exists(failure)).toBe(false);
    const left = (await live.db.query('SELECT current_sha256, snapshot_sha256 FROM captures')).rows;
    // Only the run that made the reference is left.
    expect(left).toHaveLength(1);
    expect(await live.store.exists(left[0].current_sha256)).toBe(true);
    for (const r of (await live.db.query('SELECT sha256 FROM artifacts')).rows) expect(await live.store.exists(r.sha256)).toBe(true);
  });

  it('records when a capture was decided on', async () => {
    broken = true;
    const [c] = (await run('shop')).captures;
    const decide = (decision: string) => live.app.inject({ method: 'POST', url: '/api/captures/review', payload: { captureIds: [c.id], decision } });
    const at = async () => (await live.db.query('SELECT reviewed_at FROM captures WHERE id = $1', [c.id])).rows[0].reviewed_at;
    await decide('rejected');
    expect(await at()).toBeInstanceOf(Date);
    await decide('pending');
    expect(await at()).toBeNull();
  });
});
