// Processes started in advance, the proxy that is the only way out for a limited project, and the recorder's sandbox.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http, { createServer, type Server } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config as baseConfig } from '../src/server/config.js';
import { HostPool, ScriptProcess } from '../src/server/jobs/hostPool.js';
import { NetProxy } from '../src/server/jobs/netProxy.js';
import { OWNER_FILE, ownerTag } from '../src/server/jobs/processTree.js';
import { IDLE_EXIT } from '../src/server/jobs/protocol.js';
import { bubblewrapWorks } from '../src/server/jobs/sandbox.js';
import { launchRecorderBrowser } from '../src/server/recorder/browser.js';
import { startLive, type Live } from './helpers/live.js';

const sandboxed = bubblewrapWorks().ok;
const mine = (prefix: string) => readdirSync(os.tmpdir()).filter((n) => n.startsWith(prefix)).filter((n) => {
  try { return readFileSync(path.join(os.tmpdir(), n, OWNER_FILE), 'utf8') === ownerTag(); } catch { return false; }
});
const until = async (what: () => boolean, ms = 20_000) => { for (const end = Date.now() + ms; !what();) { if (Date.now() > end) throw new Error('waited too long'); await new Promise((r) => setTimeout(r, 50)); } };
const listen = (s: Server | net.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

describe('the proxy', () => {
  let dir: string, site: Server, echo: net.Server, proxy: NetProxy, sitePort: number, echoPort: number;
  const blocked: string[] = [];
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vr-proxy-'));
    site = createServer((req, res) => { let body = ''; req.on('data', (b) => { body += b; }); req.on('end', () => { res.setHeader('set-cookie', ['a=1', 'b=2']); res.end(`${req.method} ${req.url} ${req.headers.host} ${req.headers['proxy-connection'] ?? '-'} ${body}`); }); });
    echo = net.createServer((s) => { s.on('error', () => undefined); s.pipe(s); });
    [sitePort, echoPort] = [await listen(site), await listen(echo)];
    proxy = new NetProxy(path.join(dir, 'p.sock'));
    proxy.onBlocked = (h) => blocked.push(h);
  });
  afterAll(async () => { proxy.close(); site.close(); echo.close(); await rm(dir, { recursive: true, force: true }); });
  const ask = (url: string, method = 'GET', body = '', more = {}) => new Promise<{ status: number; body: string; cookies: string[] }>((resolve, reject) => {
    const req = http.request({ socketPath: proxy.socketPath, path: url, method, headers: { host: new URL(url).host, 'proxy-connection': 'keep-alive', ...more } }, (res) => {
      let b = ''; res.on('data', (x) => { b += x; }); res.on('end', () => resolve({ status: res.statusCode!, body: b, cookies: res.headers['set-cookie'] ?? [] })); });
    req.on('error', reject); req.end(body);
  });
  const tunnel = (target: string) => new Promise<{ status: number; socket: net.Socket }>((resolve, reject) => {
    const req = http.request({ socketPath: proxy.socketPath, method: 'CONNECT', path: target });
    req.on('connect', (res, socket) => { socket.on('error', () => undefined); resolve({ status: res.statusCode!, socket }); }); req.on('error', reject); req.end();
  });

  it('lets nothing through until it has a list', async () => {
    await expect(ask(`http://127.0.0.1:${sitePort}/`)).rejects.toThrow();
    expect((await tunnel(`127.0.0.1:${echoPort}`)).status).toBe(403);
  });
  it('passes on what is allowed unchanged, and cuts off the rest', async () => {
    proxy.allow(['127.0.0.1', '*.Example.com']);
    expect(await ask(`http://127.0.0.1:${sitePort}/x?y=1`, 'POST', 'hello')).toEqual({ status: 200, body: `POST /x?y=1 127.0.0.1:${sitePort} - hello`, cookies: ['a=1', 'b=2'] });
    await expect(ask(`http://localhost:${sitePort}/`)).rejects.toThrow();
    await expect(ask('http://example.com.evil.test/')).rejects.toThrow();
    // The browser calls home by itself. That stays blocked, but is nothing the script did.
    await expect(ask('http://www.google.com/', 'GET', '', { 'user-agent': 'Mozilla/5.0 HeadlessChrome/160.0.0.0 Safari/537.36' })).rejects.toThrow();
    const t = await tunnel(`127.0.0.1:${echoPort}`);
    expect(t.status).toBe(200);
    const back = new Promise((r) => t.socket.once('data', (b: Buffer) => r(b.toString())));
    t.socket.write('through');
    expect(await back).toBe('through');
    t.socket.destroy();
    for (const target of [`localhost:${echoPort}`, '[::1]:1', 'nonsense', '']) expect((await tunnel(target || 'x')).status).toBe(403);
    expect(blocked).toEqual(['127.0.0.1', 'localhost', 'example.com.evil.test', '[::1]']);
  });
  it('survives a site that is not there and connections that break off', async () => {
    const dead = net.createServer(); const port = await listen(dead); await new Promise((r) => dead.close(r));
    await expect(ask(`http://127.0.0.1:${port}/`)).rejects.toThrow();
    expect((await tunnel(`127.0.0.1:${port}`)).status).toBe(502);
    for (let i = 0; i < 20; i++) { const s = net.connect(proxy.socketPath); s.on('error', () => undefined); s.write('CONNECT 127.0.0.1:'); s.destroy(); }
    expect((await ask(`http://127.0.0.1:${sitePort}/`)).status).toBe(200);
  });
});

const script = (body: string) => `import { defineScenario } from '@visual-regression/sdk';\nexport default defineScenario({ name: 'x', run: async ({ page, capture, baseUrl, log }) => {\n${body}\n} });`;

describe('scenarios with a browser kept ready', () => {
  let live: Live, ws: Server, wsPort: number;
  beforeAll(async () => {
    // The live helper copies this configuration.
    baseConfig.warmBrowserMinutes = 10;
    ws = createServer((_q, r) => r.end('other'));
    ws.on('upgrade', (req, s) => {
      s.on('error', () => undefined);
      s.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')}\r\n\r\n`);
      s.write(Buffer.from([0x81, 2, 0x68, 0x69]));
    });
    wsPort = await listen(ws);
    live = await startLive({
      site: (_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<body style="margin:0;font-family:sans-serif"><h1>Shop</h1></body>'); },
      scripts: {
        plain: script(`await page.goto(baseUrl); await capture('x');`),
        marks: script(`const fs = await import('node:fs'); const os = await import('node:os'); await page.goto(baseUrl);
          log('cookie=' + await page.evaluate(() => document.cookie + (localStorage.getItem('v') ?? '')) + ' global=' + globalThis.left + ' file=' + fs.existsSync(os.tmpdir() + '/left'));
          await page.evaluate(() => { document.cookie = 'c=1'; localStorage.setItem('v', '1'); }); globalThis.left = 1; fs.writeFileSync(os.tmpdir() + '/left', 'x'); await capture('x');`),
        reach: script(`const net = await import('node:net'); await page.goto(baseUrl); const r = {}; const tried = async (n, f) => { try { r[n] = await f(); } catch (e) { r[n] = 'failed'; } };
          const other = 'http://localhost:${wsPort}/', same = 'http://127.0.0.1:${wsPort}/';
          const socket = (u) => page.evaluate((x) => new Promise((ok, no) => { const w = new WebSocket(x); w.onmessage = (m) => ok(m.data); w.onerror = () => no(new Error('ws')); }), u);
          await tried('fetchAllowed', async () => (await fetch(same)).status); await tried('fetchOther', async () => (await fetch(other)).status);
          await tried('rawSocket', () => new Promise((ok, no) => { const s = net.connect(${wsPort}, '127.0.0.1', () => ok('open')); s.on('error', no); }));
          await tried('wsAllowed', () => socket(same.replace('http', 'ws'))); await tried('wsOther', () => socket(other.replace('http', 'ws')));
          await tried('pageOther', async () => page.evaluate((u) => fetch(u, { mode: 'no-cors' }).then(() => 'open'), other));
          log(JSON.stringify(r)); await capture('x');`),
      },
    });
  });
  afterAll(async () => { baseConfig.warmBrowserMinutes = 0; await live?.stop(); ws.close(); });

  it('gives the same picture, and nothing left by the scenario before', async () => {
    const cold = await live.run('plain');
    await until(() => mine('vr-run-').length === 1);
    const warm = await live.run('plain');
    expect(warm.item.status).toBe('done');
    expect(warm.captures[0].current_sha256).toBe(cold.captures[0].current_sha256);
    for (let i = 0; i < 3; i++) {
      const { item } = await live.run('marks');
      expect(item.diagnostics.logs, item.error).toContain('cookie= global=undefined file=false');
    }
  });

  it.skipIf(!sandboxed)('limits the script\'s own requests too, and says what it blocked', async () => {
    const set = (network: object) => live.db.query(`UPDATE projects SET settings = settings || $2 WHERE id = $1`, [live.projectId, JSON.stringify({ network })]);
    const seen = async () => { const { item, captures } = await live.run('reach'); expect(item.error).toBeNull(); expect(captures).toHaveLength(1); return { item, r: JSON.parse(item.diagnostics.logs.find((l: string) => l.startsWith('{'))) }; };
    const open = await seen();
    expect(open.r).toEqual({ fetchAllowed: 200, fetchOther: 200, rawSocket: 'open', wsAllowed: 'hi', wsOther: 'hi', pageOther: 'open' });
    await set({ mode: 'allowlist', allowedHosts: [] });
    try {
      // Twice: started for the scenario, then taken from the ones kept ready.
      for (let i = 0; i < 2; i++) {
        const { item, r } = await seen();
        expect(r).toEqual({ fetchAllowed: 200, fetchOther: 'failed', rawSocket: 'failed', wsAllowed: 'hi', wsOther: 'failed', pageOther: 'failed' });
        expect(item.diagnostics.networkLimit).toBe('everything');
        expect(item.diagnostics.logs).toContain("blocked by the project's network policy: localhost");
        expect(JSON.stringify(item.diagnostics.failedRequests)).toContain("(blocked by the project's network policy)");
      }
    } finally { await set({ mode: 'open', allowedHosts: [] }); }
    expect((await seen()).r).toEqual(open.r);
  });

  it('starts one after another where there are fewer processors than slots, and says what the start took', async () => {
    const usual = live.config.workerConcurrency;
    await live.pause();
    live.config.workerConcurrency = os.availableParallelism() + 2;
    await live.resume();
    try {
      await Promise.all([1, 2, 3].map(() => live.run('plain')));
      const items = (await live.db.query(`SELECT status, diagnostics, extract(epoch FROM started_at)::float8 * 1000 AS claimed FROM run_items ORDER BY started_at DESC LIMIT 3`)).rows
        .map((i) => ({ ...i, begins: i.claimed + (i.diagnostics.start.turn ?? 0), ready: i.claimed + i.diagnostics.phases.preparing })).sort((a, b) => a.ready - b.ready);
      expect(items.map((i) => i.status)).toEqual(['done', 'done', 'done']);
      for (const i of items) expect(Object.keys(i.diagnostics.start)).toEqual(expect.arrayContaining(['process', 'script', 'browser', 'page']));
      // Within the time it takes to pass a message on.
      for (const k of [1, 2]) expect(items[k].begins).toBeGreaterThan(items[k - 1].ready - 100);
      expect(items[2].diagnostics.start.turn).toBeGreaterThan(50);
    } finally {
      await live.pause();
      live.config.workerConcurrency = usual;
      await live.resume();
    }
  });

  it('passes the turn on when a waiting scenario is cancelled', async () => {
    const pool = new HostPool({ ...live.config, workerConcurrency: 64 });
    const never = new AbortController().signal, stop = new AbortController();
    const order: string[] = [];
    const pass = await pool.turn(never);
    const second = pool.turn(stop.signal).then((p) => { order.push('cancelled'); p(); });
    const third = pool.turn(never).then((p) => { order.push('third'); p(); });
    stop.abort();
    await second;
    // The first is still starting, so the third goes on waiting.
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(['cancelled']);
    pass();
    await third;
    expect(order).toEqual(['cancelled', 'third']);
    await pool.close();
  });

  it('leaves nothing behind when the worker stops', async () => {
    await live.run('plain');
    await until(() => mine('vr-run-').length === 1);
    await live.pause();
    expect(mine('vr-run-')).toEqual([]);
    await live.resume();
  });

  it('replaces a prepared process that ended, one of another kind, and one kept too long', async () => {
    const pool = new HostPool({ ...live.config, workerConcurrency: 64 });
    const spare = () => (pool as unknown as { spare: ScriptProcess | null }).spare;
    const use = async (mode: 'open' | 'rules' | 'proxied') => { const p = pool.take(mode); const warm = p.warm; await p.dispose(); pool.release(mode); return warm; };
    expect(await use('open')).toBe(false);
    const first = spare()!;
    first.child.kill('SIGKILL');
    await until(() => spare() === null);
    expect(await use('open')).toBe(false);
    expect(await use('open')).toBe(true);
    // The browser of `rules` depends on the project's list, so it is never prepared.
    const waiting = spare();
    expect(await use('rules')).toBe(false);
    expect(spare()).toBe(waiting);
    await pool.close();
    expect(waiting!.alive).toBe(false);
    expect(await use('open')).toBe(false);
    expect(spare()).toBeNull();
    const short = new HostPool({ ...live.config, workerConcurrency: 64, warmBrowserMinutes: 0.01 });
    const p = short.take('open'); await p.dispose(); short.release('open');
    await until(() => (short as unknown as { spare: unknown }).spare === null);
    await short.close();
  });

  it('a prepared process whose browser ends gives up by itself, with a code the worker takes for a problem of its own', async () => {
    const p = new ScriptProcess(live.config, 'open');
    const code = new Promise<number | null>((r) => p.child.once('exit', r));
    await new Promise<void>((r) => { p.child.on('message', (m: { type: string }) => { if (m.type === 'browser') r(); }); p.send({ type: 'prepare', chromiumPath: live.config.chromiumPath }); });
    const browsers = readdirSync('/proc').filter((d) => /^\d+$/.test(d)).filter((d) => {
      // Some systems show the arguments as one text, so this looks at all of it.
      try { const c = readFileSync(`/proc/${d}/cmdline`, 'utf8'); return /chrom/.test(c.split(/[\0 ]/)[0]) && c.includes(p.tmp); } catch { return false; }
    });
    expect(browsers.length).toBeGreaterThan(0);
    for (const b of browsers) try { process.kill(Number(b), 'SIGKILL'); } catch { /* went with the first */ }
    expect(await code).toBe(IDLE_EXIT);
    await p.dispose();
  });
});

describe.skipIf(!sandboxed)('the browser of the recorder', () => {
  it('opens the site but no file of the server, and is gone after closing', async () => {
    const site = createServer((_q, r) => r.end('<h1>hello</h1>'));
    const port = await listen(site);
    const browser = await launchRecorderBrowser({ chromiumPath: baseConfig.chromiumPath, scriptSandbox: 'auto' }, []);
    const pid = browser.process()!.pid!;
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${port}/`);
      expect(await page.evaluate(() => document.body.innerText)).toContain('hello');
      const text = async (url: string) => page.goto(url).then(() => page.evaluate(() => document.body.innerText), () => 'refused');
      expect(await text(`file://${fileURLToPath(import.meta.url)}`)).toBe('refused');
      expect(await text(`file:///proc/${process.pid}/environ`)).toBe('refused');
      expect(mine('vr-step-')).toHaveLength(1);
    } finally { await browser.close(); site.close(); }
    await until(() => mine('vr-step-').length === 0);
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
  });
});
