// Starting runs from the machine that deploys a site: the server's certificate, the checked-out commit, the downloads and the dialog.
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import puppeteer, { type Browser, type Page } from 'puppeteer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { certificateToTrust } from '../src/server/routes/afterDeploy.js';
import { hashToken } from '../src/server/security/auth.js';
import { promoteCaptures } from '../src/server/services/references.js';
import { deployCommand } from '../src/shared/afterDeploy.js';
import { ensureClientBuilt, startLive, type Live } from './helpers/live.js';

const SCRIPT = `export default { run: async ({ page, capture, baseUrl }) => { await page.goto(baseUrl); await capture('home'); } };`;
const TOKEN = 'vr_test_token_of_the_deploy_script', OTHER = 'vr_test_token_of_another_project';

describe('the command', () => {
  it('quotes what a shell would take apart', () => {
    const o = { url: 'https://vr.test:8765', project: 'Shop', environment: 'dev', certificate: false };
    expect(deployCommand(o)).toBe('node vr-ci.mjs --url https://vr.test:8765 --project Shop --env dev --git');
    const odd = deployCommand({ ...o, project: `Ann's $HOME shop`, tag: 'quick', certificate: true });
    const seen = execFileSync('sh', ['-c', odd.replace('node vr-ci.mjs', `printf '%s\\n'`)], { encoding: 'utf8' }).trim().split('\n');
    expect(seen).toEqual(['--url', 'https://vr.test:8765', '--project', `Ann's $HOME shop`, '--env', 'dev', '--tags', 'quick', '--git', '--ca', 'vr-certificate.pem']);
  });
});

describe('a server with a certificate of its own making', () => {
  let live: Live, app: FastifyInstance, url: string, dir: string, browser: Browser, certFile: string;
  /** Runs the CI script as another machine would, which knows nothing about this server. */
  const ci = (args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) => new Promise<{ code: number; out: string; ms: number }>((resolve) => {
    const { GITHUB_ACTIONS: _a, GITLAB_CI: _b, NODE_EXTRA_CA_CERTS: _c, ...env } = process.env;
    const started = Date.now();
    execFile(process.execPath, [path.resolve('scripts/vr-ci.mjs'), '--url', url, '--project', 'Live', '--env', 'test', ...args], { cwd: opts.cwd ?? dir, env: { ...env, VR_TOKEN: TOKEN, ...opts.env } },
      (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr, ms: Date.now() - started }));
  });
  const make = (name: string, subject: string) => {
    const [key, cert] = [path.join(dir, `${name}.key`), path.join(dir, `${name}.pem`)];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', `/CN=${name}`, '-addext', `subjectAltName=${subject}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
    return { key, cert };
  };
  const last = async () => (await live.db.query('SELECT commit_sha, branch, repository FROM runs ORDER BY created_at DESC LIMIT 1')).rows[0];

  beforeAll(async () => {
    await ensureClientBuilt();
    dir = await mkdtemp(path.join(os.tmpdir(), 'vr-deploy-'));
    const { key, cert } = make('server', 'IP:127.0.0.1');
    certFile = cert;
    live = await startLive({ site: (_req, res) => { res.setHeader('content-type', 'text/html'); res.end('<h1>Shop</h1>'); }, scripts: { home: SCRIPT } });
    const other = (await live.db.query(`INSERT INTO projects (name, settings) VALUES ('Other', '{}') RETURNING id`)).rows[0].id;
    for (const [token, project] of [[TOKEN, live.projectId], [OTHER, other]]) {
      await live.db.query(`INSERT INTO api_tokens (name, role, token_hash, created_by, project_ids) VALUES ($1, 'editor', $2, 't', $3)`, [token.slice(0, 40), hashToken(token), [project]]);
    }
    app = await buildApp({ db: live.db, store: live.store, recorder: new RecorderManager(1), config: { ...live.config, tlsCertFile: cert, tlsKeyFile: key } },
      { https: { cert: await readFile(cert), key: await readFile(key) } });
    await app.listen({ host: '127.0.0.1', port: 0 });
    url = `https://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => { await browser?.close(); await app?.close(); await live?.stop(); if (dir) await rm(dir, { recursive: true, force: true }); });

  it('offers the certificate that vouches for itself, and never what else is in the file', async () => {
    const both = path.join(dir, 'both.pem');
    await writeFile(both, `${await readFile(path.join(dir, 'server.key'), 'utf8')}\n${await readFile(certFile, 'utf8')}`);
    expect(await certificateToTrust({ tlsCertFile: both })).toBe(await readFile(certFile, 'utf8'));
    // One that somebody else issued is for them to hand out.
    const issued = path.join(dir, 'issued.pem');
    execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=issued', '-keyout', path.join(dir, 'issued.key'), '-out', path.join(dir, 'issued.csr')], { stdio: 'ignore' });
    execFileSync('openssl', ['x509', '-req', '-in', path.join(dir, 'issued.csr'), '-CA', certFile, '-CAkey', path.join(dir, 'server.key'), '-CAcreateserial', '-days', '2', '-out', issued], { stdio: 'ignore' });
    expect(await certificateToTrust({ tlsCertFile: issued })).toBeNull();
    expect(await certificateToTrust({ tlsCertFile: undefined })).toBeNull();
    expect((await live.app.inject({ url: '/api/ci/certificate', headers: { authorization: `Bearer ${TOKEN}` } })).statusCode).toBe(404);
  });

  it('gives a token limited to a project both downloads, and nobody without one', async () => {
    const get = (at: string, token?: string) => app.inject({ url: at, headers: token ? { authorization: `Bearer ${token}` } : {} });
    expect((await get('/api/ci', TOKEN)).json()).toEqual({ url: null, certificate: true });
    const runner = await get('/api/ci/runner', TOKEN), cert = await get('/api/ci/certificate', TOKEN);
    expect(runner.body).toBe(await readFile('scripts/vr-ci.mjs', 'utf8'));
    expect(cert.body).toBe(await readFile(certFile, 'utf8'));
    expect(cert.body).not.toContain('PRIVATE');
    for (const at of ['/api/ci', '/api/ci/runner', '/api/ci/certificate']) expect((await get(at)).statusCode, at).toBe(401);
  });

  it('says at once what to do about a certificate, and works with the file', async () => {
    const plain = await ci([]);
    expect(plain).toMatchObject({ code: 2, out: expect.stringContaining('pass it with --ca') });
    // Far less than the two minutes a server that is restarting gets.
    expect(plain.ms).toBeLessThan(30_000);
    const wrong = make('wrong', 'IP:127.0.0.1');
    expect(await ci(['--ca', wrong.cert])).toMatchObject({ code: 2, out: expect.stringContaining('is not the one in') });
    expect(await ci(['--ca', path.join(dir, 'server.key')])).toMatchObject({ code: 2, out: expect.stringContaining('not a certificate') });
    expect(await ci(['--ca', certFile, '--url', url.replace('127.0.0.1', 'localhost')])).toMatchObject({ code: 2, out: expect.stringContaining('made for another address') });

    expect(await ci(['--ca', certFile])).toMatchObject({ code: 1, out: expect.stringContaining('1 capture(s): missing_reference') });
    const captures = (await live.db.query(`SELECT id FROM captures`)).rows;
    await promoteCaptures(live.db, { items: captures.map((c) => ({ captureId: c.id, expectedRevision: 0 })), reviewer: 'r', comment: '' });
    // Beside one that the machine already trusts, such as a company's.
    expect((await ci(['--ca', certFile], { env: { NODE_EXTRA_CA_CERTS: wrong.cert } })).code).toBe(0);
    expect(await ci(['--ca', certFile], { env: { VR_TOKEN: OTHER } })).toMatchObject({ code: 2, out: expect.stringContaining('no project named') });
  });

  it('records the commit that is checked out, and mentions what is not in it', async () => {
    const repo = await mkdtemp(path.join(dir, 'repo-'));
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...a], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const run = () => ci(['--ca', certFile, '--git'], { cwd: repo });
    expect(await run()).toMatchObject({ code: 2, out: expect.stringContaining('--git needs a folder') });
    git('init', '-b', 'main');
    await writeFile(path.join(repo, 'index.html'), 'a');
    git('add', '.');
    git('commit', '-m', '1');
    git('remote', 'add', 'origin', 'git@github.com:acme/shop.git');
    const commit = git('rev-parse', 'HEAD');
    // A file Git was never told about, such as the runner itself, is no change to the site.
    await writeFile(path.join(repo, 'vr-ci.mjs'), '');
    const clean = await run();
    expect(clean.code, clean.out).toBe(0);
    expect(clean.out).not.toContain('warning');
    expect(await last()).toEqual({ commit_sha: commit, branch: 'main', repository: 'acme/shop' });

    await writeFile(path.join(repo, 'index.html'), 'b');
    git('remote', 'set-url', 'origin', 'https://git.example.test/acme/shop.git');
    git('checkout', '--detach');
    const dirty = await run();
    expect(dirty.out).toContain(`not in commit ${commit.slice(0, 12)}`);
    expect(dirty.out).toContain('no branch is checked out');
    expect(await last()).toEqual({ commit_sha: commit, branch: null, repository: null });
  });

  describe('in the browser', () => {
    const problems: string[] = [];
    let axe: string;
    const open = async (width: number, role: 'admin' | 'viewer') => {
      const token = `vr_test_token_${role}_${width}`;
      await live.db.query(`INSERT INTO api_tokens (name, role, token_hash, created_by) VALUES ($1, $2, $3, 't')`, [`${role}-${width}`, role, hashToken(token)]);
      const page = await (await browser.createBrowserContext()).newPage();
      page.on('pageerror', (e) => problems.push(String(e)));
      await page.setViewport({ width, height: 900, isMobile: width < 1000, hasTouch: width < 1000 });
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      await page.evaluate((t) => fetch('/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: t }) }).then((r) => r.text()), token);
      await page.goto(`${url}/#/projects?id=${live.projectId}`, { waitUntil: 'domcontentloaded' });
      await page.reload({ waitUntil: 'networkidle0' });
      await page.locator('button[aria-label="Project actions"]').click();
      await page.locator('::-p-xpath(//*[@role="menuitem"][contains(., "Run after a deploy")])').click();
      await page.waitForSelector('[role="dialog"] code[aria-label="Command"]');
      return page;
    };
    const text = (page: Page, label: string) => page.$eval(`[role="dialog"] code[aria-label="${label}"]`, (el) => el.textContent);
    const scan = async (page: Page, where: string) => {
      await page.evaluate(axe);
      const found = await page.evaluate(async () => (await (window as any).axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] }))
        .violations.flatMap((v: any) => v.nodes.map((n: any) => `${v.id} | ${n.target.join(' ')} | ${n.any[0]?.message ?? ''}`)));
      problems.push(...found.map((f: string) => `${where}: ${f}`));
      if (await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) problems.push(`${where}: scrolls sideways`);
    };

    it('shows the finished command, and a token for this project only', async () => {
      axe = await readFile(path.resolve('node_modules/axe-core/axe.min.js'), 'utf8');
      browser = await puppeteer.launch({ headless: true, acceptInsecureCerts: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: process.env.CHROMIUM_NO_SANDBOX === 'true' ? ['--no-sandbox'] : [] });
      const page = await open(1440, 'admin');
      expect(await text(page, 'Command')).toBe(`node vr-ci.mjs --url ${url} --project Live --env test --git --ca vr-certificate.pem`);
      await page.locator('::-p-xpath(//button[normalize-space()="Create token"])').click();
      await page.waitForSelector('[role="dialog"] code[aria-label="Token"]');
      const token = (await text(page, 'Token'))!.replace('export VR_TOKEN=', '');
      const made = (await live.db.query('SELECT role, project_ids, expires_at FROM api_tokens WHERE token_hash = $1', [hashToken(token)])).rows[0];
      expect(made).toMatchObject({ role: 'editor', project_ids: [live.projectId], expires_at: expect.any(Date) });
      // What the dialog shows is all another machine needs.
      expect((await ci(['--ca', certFile], { env: { VR_TOKEN: token } })).code).toBe(0);
      await scan(page, '1440');
      for (const width of [820, 390]) await scan(await open(width, 'viewer'), String(width));
      expect(problems).toEqual([]);
    });
  });
});
