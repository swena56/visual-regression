// Getting a project to work: checking addresses and sign-ins, finding pages, advice, unreachable sites, previews and the setup list.
import { createServer as createNet, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { profileAt } from '../src/server/capture/login.js';
import { pickPages } from '../src/server/recorder/findPages.js';
import { RecorderManager, type RecorderSession } from '../src/server/recorder/session.js';
import { withDefaults } from '../src/server/routes/schemas.js';
import { compileSteps } from '../src/server/scripts/builder.js';
import { encryptSecret } from '../src/server/security/secrets.js';
import { requirementFor } from '../src/server/security/auth.js';
import { adviceFor, connectionProblem } from '../src/shared/advice.js';
import { ScenarioStepsSchema } from '../src/shared/steps.js';
import { startLive, type Live } from './helpers/live.js';

describe('advice', () => {
  it('knows the usual failures and says nothing about others', () => {
    const code = (e: string) => adviceFor(e)?.code;
    expect(code('net::ERR_CERT_AUTHORITY_INVALID at https://a.test/')).toBe('certificate');
    expect(code('net::ERR_NAME_NOT_RESOLVED at https://a.test/')).toBe('unknown_host');
    expect(adviceFor('net::ERR_CONNECTION_REFUSED at http://localhost:3000/')).toMatchObject({ code: 'refused', text: expect.stringContaining('container') });
    expect(code('net::ERR_SSL_PROTOCOL_ERROR at https://a.test/')).toBe('tls');
    expect(code('Navigation timeout of 30000 ms exceeded')).toBe('load_timeout');
    expect(code('Waiting for selector `#x` failed')).toBe('selector');
    expect(code('session check failed: "#u" did not appear; the cookies may have expired')).toBe('signed_out');
    expect(code("net::ERR_NAME_NOT_RESOLVED at https://a.test/ (blocked by the project's network policy)")).toBe('blocked');
    for (const e of ['the cart is empty', '', null]) expect(adviceFor(e)).toBeNull();
  });
  it('tells a site that cannot be reached from a page that fails', () => {
    expect(connectionProblem('start script "x": net::ERR_CONNECTION_REFUSED at http://a.test/')).toEqual({ kind: 'refused', url: 'http://a.test/' });
    for (const e of ['Navigation timeout of 1 ms exceeded', 'net::ERR_ABORTED at http://a.test/', "net::ERR_NAME_NOT_RESOLVED at http://a.test/ (blocked by the project's network policy)"]) expect(connectionProblem(e)).toBeNull();
  });
});

describe('small rules', () => {
  it('counts a short look at a site and a recorder session towards one limit', () => {
    const manager = new RecorderManager(1);
    const session = { id: 's', closed: false } as RecorderSession;
    const release = manager.reserve();
    expect(() => manager.add(session)).toThrow('too many');
    release();
    manager.add(session);
    expect(() => manager.reserve()).toThrow('in use');
  });
  it('offers pages of the site once, and none that sign out, delete or download', () => {
    const urls = ['https://a.test/app/', 'https://a.test/app/items/1', 'https://a.test/app/items/2', 'https://a.test/app/items/2/edit', 'https://a.test/app/faq#top', 'https://a.test/app/faq', 'https://a.test/other', 'https://b.test/app/x',
      'https://a.test/app/logout', 'https://a.test/app/list?page=1', 'https://a.test/app/list?page=2', 'https://a.test/app/price.pdf', 'https://a.test/app/#/spa', 'mailto:x@a.test'];
    expect(pickPages('https://a.test/app', [...urls.map((url) => ({ url })), { url: 'https://a.test/app/bye', text: 'Sign out' }]))
      .toEqual(['/', '/items/1', '/items/2/edit', '/faq', '/list?page=1', '/#/spa']);
  });
  it('moves only the environment\'s own addresses of a profile to a preview', () => {
    const p = { kind: 'form' as const, loginUrl: 'https://a.test/login?x=1', usernameSelector: '', passwordSelector: '', username: '' };
    expect(profileAt(p, 'https://a.test', 'https://p.test').loginUrl).toBe('https://p.test/login?x=1');
    expect(profileAt({ ...p, loginUrl: 'https://sso.test/login' }, 'https://a.test', 'https://p.test').loginUrl).toBe('https://sso.test/login');
    expect(profileAt({ ...p, kind: 'cookies', loginUrl: '/', cookieUrl: 'https://a.test/api' }, 'https://a.test', 'https://p.test')).toMatchObject({ loginUrl: '/', cookieUrl: 'https://p.test/api' });
  });
});

const FORM = '<form method="post" action="/login"><input name="user"><input name="pass" type="password"><button>Go</button></form>';

describe('with a real site', () => {
  let live: Live, base: string, dead: string;
  let sessionEnds = false, asked: string[] = [];
  const secret = process.env.SECRET_KEY;
  const post = async (url: string, payload: object) => { const r = await live.app.inject({ method: 'POST', url, payload }); return { status: r.statusCode, body: r.json() }; };
  const set = async (settings: object) => { await live.db.query('UPDATE projects SET settings = settings || $2 WHERE id = $1', [live.projectId, JSON.stringify(settings)]); };
  const at = (baseUrl: string) => set({ environments: { test: { baseUrl } } });
  /** Runs these scenarios in one run, to its end. */
  const run = async (names: string[], more: object = {}) => {
    const r = await post(`/api/projects/${live.projectId}/runs`, { environment: 'test', scenarioIds: names.map((n) => live.scenarios[n]), ...more });
    if (r.status !== 201) return { status: r.status, message: r.body.message as string, run: null as any };
    for (const end = Date.now() + 60_000; ;) {
      const got = (await live.app.inject({ url: `/api/runs/${r.body.id}` })).json();
      if (got.status === 'completed') return { status: 201, message: '', run: got };
      if (Date.now() > end) throw new Error('the run did not finish');
      await new Promise((x) => setTimeout(x, 100));
    }
  };
  const steps = (name: string, list: unknown[]) => compileSteps(ScenarioStepsSchema.parse({ name, viewports: ['small'], steps: list }), '@visual-regression/sdk');
  const open = [{ type: 'navigate', url: '/' }, { type: 'capture', key: 'home' }];

  beforeAll(async () => {
    process.env.SECRET_KEY = 'setup-test-secret-key';
    const closed = createNet();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    dead = `http://127.0.0.1:${(closed.address() as AddressInfo).port}`;
    await new Promise((r) => closed.close(r));
    live = await startLive({
      site: (req, res) => {
        asked.push(req.url!);
        if (req.url === '/sitemap.xml') { res.setHeader('content-type', 'application/xml'); res.end(`<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${base}/hidden</loc></url><url><loc>http://elsewhere.test/x</loc></url></urlset>`); return; }
        res.setHeader('content-type', 'text/html');
        if (req.url === '/login' && req.method === 'POST') { res.statusCode = 303; res.setHeader('set-cookie', 's=1; Path=/'); res.setHeader('location', '/account'); res.end(); return; }
        const signedIn = /s=1/.test(req.headers.cookie ?? '') && !sessionEnds;
        if (req.url === '/login' || (req.url === '/account' && !signedIn)) { res.end(`<title>Sign in</title>${FORM}`); return; }
        res.end(`<title>Shop</title><h1>${req.url}</h1><a href="/items/1">a</a><a href="/items/2">b</a><a href="/logout">Log out</a><a href="http://elsewhere.test/">c</a>`);
      },
      scripts: {
        one: steps('one', open), two: steps('two', open), three: steps('three', open), four: steps('four', open),
        account: steps('account', [{ type: 'authenticate', profile: 'staff' }, { type: 'navigate', url: '/account' }, { type: 'capture', key: 'account' }]),
        nothing: steps('nothing', [{ type: 'navigate', url: '/' }]),
        text: steps('text', [{ type: 'navigate', url: '/' }, { type: 'waitForSelector', selector: '#none', timeoutMs: 200 }]),
      },
    });
    base = withDefaults((await live.db.query('SELECT settings FROM projects')).rows[0].settings).environments.test.baseUrl;
    const form = { kind: 'form', loginUrl: '/login', usernameSelector: '[name=user]', passwordSelector: '[name=pass]', username: 'u', passwordCipher: encryptSecret('p') };
    await set({ authProfiles: { staff: form, spare: { ...form, kind: 'cookies', cookieUrl: `${base}/`, passwordCipher: encryptSecret('[{"name":"s","value":"0"}]'), signedOutSelector: '[name=pass]', loginUrl: '/account', successSelector: 'h1' } } });
  });
  afterAll(async () => { if (secret === undefined) delete process.env.SECRET_KEY; else process.env.SECRET_KEY = secret; await live?.stop(); });

  it('checks an address, and gives back its place for the next browser', async () => {
    expect((await post('/api/check-address', { address: base })).body).toMatchObject({ ok: true, title: 'Shop', status: 200 });
    expect((await post('/api/check-address', { address: dead })).body).toMatchObject({ ok: false, advice: { code: 'refused' } });
    expect((await post('/api/check-address', { address: 'http://no-such-host.invalid' })).body).toMatchObject({ ok: false, advice: { code: 'unknown_host' } });
    expect((await post('/api/check-address', { address: 'file:///etc/passwd' })).status).toBe(400);
    // One browser is allowed here, so two at once collide.
    const both = await Promise.all([post('/api/check-address', { address: base }), post('/api/check-address', { address: base })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(requirementFor('POST', '/api/check-address')).toBe('editor');
  });

  it('finds pages from links and the sitemap, and asks for nothing else', async () => {
    asked = [];
    const { body } = await post(`/api/projects/${live.projectId}/find-pages`, { environment: 'test' });
    expect(body).toMatchObject({ ok: true, pages: ['/', '/items/1', '/hidden'], more: false });
    expect([...new Set(asked)].filter((u) => u !== '/favicon.ico').sort()).toEqual(['/', '/sitemap.xml']);
  });

  it('shows whether a sign-in works', async () => {
    const check = (name: string) => post(`/api/projects/${live.projectId}/auth-profiles/${name}/check`, { environment: 'test' });
    expect((await check('staff')).body).toMatchObject({ ok: true, url: `${base}/account`, image: expect.stringMatching(/^\/9j\//) });
    sessionEnds = true;
    expect((await check('staff')).body).toMatchObject({ ok: false, message: expect.stringContaining('signed out'), advice: { code: 'signed_out' }, image: expect.any(String) });
    sessionEnds = false;
  });

  it('never captures the login page of a sign-in that ended', async () => {
    const good = await live.run('account');
    expect(good.item.status, good.item.error).toBe('done');
    sessionEnds = true;
    const { item, captures } = await live.run('account');
    sessionEnds = false;
    expect(item).toMatchObject({ status: 'script_failure', error: expect.stringContaining('signed out') });
    expect(captures).toEqual([]);
  });

  it('stops trying a site that cannot be reached, fails the run, and repeats everything on request', async () => {
    await at(dead);
    const { run: r } = await run(['one', 'two', 'three', 'four']);
    await at(base);
    expect(r.items.map((i: any) => i.status)).toEqual(Array(4).fill('script_failure'));
    expect(r.items.map((i: any) => i.attempts).sort()).toEqual([0, 0, 1, 1]);
    expect(r.causes).toHaveLength(1);
    const verdict = (await live.app.inject({ url: `/api/runs/${r.id}/verdict` })).json();
    expect(verdict).toMatchObject({ verdict: 'fail', causes: [{ text: expect.stringContaining('ERR_CONNECTION_REFUSED') }] });
    expect(verdict.causes[0].items).toHaveLength(4);
    expect((await post(`/api/runs/${r.id}/retry`, {})).body).toMatchObject({ items: 4 });
    // It still belongs to the address it was started for.
    await expect.poll(async () => (await live.app.inject({ url: `/api/runs/${r.id}` })).json().status, { timeout: 60_000 }).toBe('completed');
  });

  it('goes on when a scenario has worked, or when the failures are not about the connection', async () => {
    const { run: r } = await run(['text', 'one', 'account', 'nothing']);
    expect(r.items.every((i: any) => i.attempts === 1)).toBe(true);
    // One scenario had worked before the site went away.
    const id = r.id, error = `net::ERR_CONNECTION_REFUSED at ${base}/`;
    const { stopUnreachable } = await import('../src/server/jobs/worker.js');
    expect(await stopUnreachable(live.db as never, id, error)).toBe(0);
  });

  it('tests a preview address only on a host the project names', async () => {
    const preview = base.replace('127.0.0.1', 'localhost');
    asked = [];
    expect(await run(['account'], { baseUrl: preview })).toMatchObject({ status: 400, message: expect.stringContaining('preview hosts') });
    expect(asked).toEqual([]);
    await set({ previewHosts: ['localhost'] });
    expect(await run(['account'], { baseUrl: `${preview}/?x=1` })).toMatchObject({ status: 400 });
    const { run: r } = await run(['account'], { baseUrl: `${preview}/` });
    expect(r).toMatchObject({ base_url: preview, items: [{ status: 'done' }] });
    const key = { 'idempotency-key': 'preview-key-1' };
    const start = (baseUrl?: string) => live.app.inject({ method: 'POST', url: `/api/projects/${live.projectId}/runs`, headers: key, payload: { environment: 'test', scenarioIds: [live.scenarios.one], baseUrl } });
    expect([(await start(preview)).statusCode, (await start(preview)).statusCode, (await start(`${preview}/other`)).statusCode]).toEqual([201, 200, 409]);
  });

  it('says what is left to set up, and what does nothing', async () => {
    const setup = (await live.app.inject({ url: `/api/projects/${live.projectId}/setup` })).json();
    expect(setup).toMatchObject({ address: true, scenario: true, captured: true, approved: false, automatic: false, unusedProfiles: ['spare'] });
    expect(setup.withoutCapture.map((s: any) => s.name)).toEqual(['nothing', 'text']);
    expect(setup.reviewRunId).toBeTruthy();
    expect((await live.app.inject({ url: '/api/projects/00000000-0000-4000-8000-000000000000/setup' })).statusCode).toBe(404);
  });
});
