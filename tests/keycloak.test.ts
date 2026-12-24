// Single sign-on against a real Keycloak, in a real browser. Needs one running (see the "sso" job in CI):
//   docker run -d -p 127.0.0.1:18791:8080 -v "$PWD/tests/helpers/keycloak-realm.json:/opt/keycloak/data/import/realm.json:ro" \
//     quay.io/keycloak/keycloak start-dev --import-realm
//   KEYCLOAK_ISSUER=http://127.0.0.1:18791/realms/main npx vitest run tests/keycloak.test.ts
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import puppeteer, { type Browser } from 'puppeteer';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/server/app.js';
import { config } from '../src/server/config.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { oidcConfigFromEnv } from '../src/server/security/oidc.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

const issuer = process.env.KEYCLOAK_ISSUER;
const APP = 'http://127.0.0.1:18790'; // The redirect address registered in the realm.

describe.skipIf(!issuer)('single sign-on with Keycloak', () => {
  let t: TestDatabase;
  let app: FastifyInstance;
  let browser: Browser;
  let dataDir: string;

  beforeAll(async () => {
    process.env.SECRET_KEY ??= 'keycloak-test-secret-key';
    t = await startTestDatabase();
    dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-kc-'));
    const store = new ArtifactStore(dataDir);
    await store.init();
    const oidc = oidcConfigFromEnv({
      OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'visual-regression', OIDC_CLIENT_SECRET: 'kc-secret/+ %1',
      OIDC_REDIRECT_URL: `${APP}/api/auth/oidc/callback`, OIDC_ROLE_MAP: 'vr-admins=admin,vr-reviewers=reviewer',
    });
    app = await buildApp({ db: t.db, store, recorder: new RecorderManager(1), config: { ...config, dataDir, scriptsDir: path.join(dataDir, 'scripts'), staticDir: path.resolve('dist/client'), oidc } });
    await app.listen({ port: Number(new URL(APP).port), host: '127.0.0.1' });
    browser = await puppeteer.launch({ headless: true, timeout: 90_000, args: process.env.CHROMIUM_NO_SANDBOX === 'true' ? ['--no-sandbox'] : [] });
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    await app?.close();
    await t?.stop();
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  /** Signs in from the app's own sign-in page, like a person would. */
  async function signIn(user: string) {
    const page = await (await browser.createBrowserContext()).newPage();
    page.setDefaultTimeout(60_000);
    await page.goto(`${APP}/`, { waitUntil: 'networkidle0' });
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.click('a[href^="/api/auth/oidc/login"]')]);
    await page.type('#username', user);
    await page.type('#password', `${user}-pass`);
    await Promise.all([page.waitForNavigation({ waitUntil: 'networkidle0' }), page.keyboard.press('Enter')]);
    const status = (url: string, method = 'GET') => page.evaluate(async (u, m) => (await fetch(u, { method: m })).status, url, method);
    return { page, status, session: await page.evaluate(async () => (await fetch('/api/session')).json()), text: () => page.evaluate(() => document.body.innerText) };
  }

  it('gives each person the role of their group, and signs out', async () => {
    const ada = await signIn('ada');
    expect(ada.session).toMatchObject({ authRequired: true, actor: 'ada@example.test', role: 'admin' });
    // In a narrow window the sidebar shows icons only, so the name is in the button's label.
    await ada.page.waitForSelector('button[aria-label="Settings, ada@example.test"]');
    expect(await ada.status('/api/tokens')).toBe(200);
    await ada.status('/api/session', 'DELETE');
    expect(await ada.status('/api/projects')).toBe(401);

    const rey = await signIn('rey');
    expect(rey.session).toMatchObject({ actor: 'rey@example.test', role: 'reviewer' });
    expect(await rey.status('/api/projects')).toBe(200);
    expect(await rey.status('/api/tokens')).toBe(403);
  }, 180_000);

  it('refuses someone without a matching group, and says why', async () => {
    const out = await signIn('out');
    expect(out.session).toMatchObject({ actor: null, role: null });
    expect(await out.text()).toContain('none of their groups map to a role here');
    expect(await out.status('/api/projects')).toBe(401);
  }, 120_000);
});
