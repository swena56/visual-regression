// Sites with a self-signed certificate: refused, unless their environment says otherwise.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OWNER_FILE, ownerTag } from '../src/server/jobs/processTree.js';
import { startLive, type Live } from './helpers/live.js';

const script = (body: string) => `import { defineScenario } from '@visual-regression/sdk';\nexport default defineScenario({ name: 'x', run: async ({ page, capture, baseUrl, log }) => {\n${body}\n} });`;

describe('a site with a self-signed certificate', () => {
  let live: Live, site: Server, dir: string, resets = 0;
  const allow = (on: boolean) => live.db.query('UPDATE projects SET settings = settings || $2 WHERE id = $1', [live.projectId, JSON.stringify({
    environments: { test: { baseUrl: `https://127.0.0.1:${(site.address() as AddressInfo).port}`, ...(on ? { ignoreCertificateErrors: true } : {}) } },
  })]);
  const record = () => live.app.inject({ method: 'POST', url: '/api/recorder/sessions', payload: { projectId: live.projectId, environment: 'test', viewport: 'small' } });

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'vr-cert-'));
    const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')];
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    site = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      if (req.url === '/reset') resets++;
      res.setHeader('content-type', 'text/html');
      res.end('<h1>Shop</h1>');
    });
    await new Promise<void>((r) => site.listen(0, '127.0.0.1', r));
    live = await startLive({
      site: (_req, res) => { res.end(); },
      scripts: {
        plain: script(`await page.goto(baseUrl); await capture('x');`),
        own: script(`await page.goto(baseUrl); log(await fetch(baseUrl + '/own').then(() => 'open', (e) => e.cause.code)); await capture('x');`),
      },
    });
  });
  afterAll(async () => { await live?.stop(); site?.close(); await rm(dir, { recursive: true, force: true }); });

  it('is refused by default', async () => {
    await allow(false);
    const { item, captures } = await live.run('plain');
    expect(item).toMatchObject({ status: 'script_failure', error: expect.stringContaining('net::ERR_CERT_AUTHORITY_INVALID') });
    expect(captures).toEqual([]);
    const refused = await record();
    expect(refused.statusCode).toBe(400);
    expect(refused.body).toContain('ERR_CERT_AUTHORITY_INVALID');
    expect(refused.body).toContain('is not trusted');
  });

  it('opens in runs and in the recorder when its environment allows it', async () => {
    await allow(true);
    const { item, captures } = await live.run('plain');
    expect(item.status, item.error).toBe('done');
    expect(captures).toHaveLength(1);
    const session = await record();
    expect(session.statusCode, session.body).toBe(201);
    await live.app.inject({ method: 'DELETE', url: `/api/recorder/sessions/${session.json().id}` });
  });

  it('covers the test data request, but not what a script requests by itself', async () => {
    await live.db.query('UPDATE projects SET settings = settings || $2 WHERE id = $1', [live.projectId, JSON.stringify({ testData: { path: '/reset' } })]);
    const { item } = await live.run('own');
    expect(item.status, item.error).toBe('done');
    expect(resets).toBe(1);
    expect(item.diagnostics.logs).toEqual([expect.stringMatching(/SELF_SIGNED_CERT/)]);
  });

  it('works in a browser that was opened before the scenario was known', async () => {
    const warm = () => readdirSync(os.tmpdir()).filter((n) => n.startsWith('vr-run-')).some((n) => { try { return readFileSync(path.join(os.tmpdir(), n, OWNER_FILE), 'utf8') === ownerTag(); } catch { return false; } });
    await live.pause();
    live.config.warmBrowserMinutes = 10;
    await live.resume();
    expect((await live.run('plain')).item.status).toBe('done');
    for (const end = Date.now() + 15_000; !warm();) { if (Date.now() > end) throw new Error('no browser was kept ready'); await new Promise((r) => setTimeout(r, 50)); }
    const { item } = await live.run('plain');
    expect(item.status, item.error).toBe('done');
  });

  it('works through the network proxy', async () => {
    await live.db.query('UPDATE projects SET settings = settings || $2 WHERE id = $1', [live.projectId, JSON.stringify({ network: { mode: 'allowlist', allowedHosts: [] } })]);
    const { item } = await live.run('plain');
    expect(item.status, item.error).toBe('done');
  });
});
