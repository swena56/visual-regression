import { mkdtemp, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { config as baseConfig, type Config } from '../src/server/config.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';
import { buildApp } from '../src/server/app.js';
import { ArtifactStore } from '../src/server/storage/artifacts.js';
import { RecorderManager } from '../src/server/recorder/session.js';
import { parseRoleMap, roleFor } from '../src/server/security/oidc.js';
import { MockIdp } from './helpers/mockIdp.js';

let t: TestDatabase;
let app: FastifyInstance;
const idp = new MockIdp();
const json = (r: { body: string }) => (r.body ? JSON.parse(r.body) : null);

beforeAll(async () => {
  process.env.SECRET_KEY = 'oidc-test-secret-key-0123456789';
  await idp.start();
  t = await startTestDatabase();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'vr-oidc-'));
  await mkdir(path.join(dataDir, 'scripts'), { recursive: true });
  const cfg: Config = {
    ...baseConfig, dataDir, scriptsDir: path.join(dataDir, 'scripts'), staticDir: path.join(dataDir, 'no-client'),
    oidc: {
      issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret,
      redirectUrl: 'https://vr.example.test/api/auth/oidc/callback', scopes: 'openid email profile groups',
      roleClaim: 'groups', roleMap: parseRoleMap('vr-admins=admin, vr-reviewers=reviewer, staff=viewer'),
      nameClaim: 'email', sessionHours: 8,
    },
  };
  const store = new ArtifactStore(dataDir);
  await store.init();
  app = await buildApp({ db: t.db, store, config: cfg, recorder: new RecorderManager(1) });
}, 240_000);

afterAll(async () => {
  await app?.close();
  await t?.stop();
  await idp.stop();
});

/** Runs the browser side of a sign-in: start, consent at the provider, callback. Returns the callback response. */
async function signIn(claims: Record<string, unknown>, returnTo?: string) {
  const start = await app.inject({ method: 'GET', url: `/api/auth/oidc/login${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ''}` });
  expect(start.statusCode, start.body).toBe(302);
  const pendingCookie = String(start.headers['set-cookie']).split(';')[0];
  const callback = idp.approve(String(start.headers.location), claims);
  return app.inject({ method: 'GET', url: callback, headers: { cookie: pendingCookie } });
}
const sessionCookie = (r: { headers: Record<string, unknown> }) => {
  const all = ([] as string[]).concat(r.headers['set-cookie'] as string | string[] ?? []);
  return all.find((c) => c.startsWith('vr_session='))?.split(';')[0];
};

describe('role mapping', () => {
  it('maps claim values to roles, first match wins, and refuses unmapped users', () => {
    const cfg = { roleClaim: 'groups', roleMap: parseRoleMap('vr-admins=admin,vr-reviewers=reviewer,*=viewer') };
    expect(roleFor(cfg, { groups: ['vr-reviewers', 'vr-admins'] })).toBe('admin');
    expect(roleFor(cfg, { groups: 'vr-reviewers' })).toBe('reviewer');
    expect(roleFor(cfg, {})).toBe('viewer');
    expect(roleFor({ roleClaim: 'roles', roleMap: parseRoleMap('a=editor') }, { roles: ['b'] })).toBeNull();
    expect(() => parseRoleMap('admins')).toThrow(/value=role/);
    expect(() => parseRoleMap('admins=root')).toThrow(/role must be one of/);
  });
});

describe('OIDC sign-in', () => {
  it('requires sign-in even before any API token exists, and offers SSO', async () => {
    expect((await app.inject({ method: 'GET', url: '/api/projects' })).statusCode).toBe(401);
    const s = json(await app.inject({ method: 'GET', url: '/api/session' }));
    expect(s).toMatchObject({ authRequired: true, actor: null, sso: { enabled: true, loginUrl: '/api/auth/oidc/login' } });
  });

  it('sends the browser to the provider with PKCE, state and nonce', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
    const u = new URL(String(r.headers.location));
    expect(u.origin + u.pathname).toBe(`${idp.issuer}/authorize`);
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
    expect(u.searchParams.get('redirect_uri')).toBe('https://vr.example.test/api/auth/oidc/callback');
    for (const k of ['state', 'nonce', 'code_challenge']) expect(u.searchParams.get(k)?.length).toBeGreaterThan(15);
    expect(String(r.headers['set-cookie'])).toMatch(/vr_oidc=.*HttpOnly.*SameSite=Lax/);
  });

  it('signs a user in with the role from their groups, records it, and signs them out', async () => {
    const done = await signIn({ sub: 'u-1', email: 'rev@example.test', groups: ['staff', 'vr-reviewers'] }, '/#/review');
    expect(done.statusCode, done.body).toBe(302);
    expect(done.headers.location).toBe('/#/review');
    const cookie = sessionCookie(done)!;
    expect(cookie).toBeTruthy();
    const session = json(await app.inject({ method: 'GET', url: '/api/session', headers: { cookie } }));
    expect(session).toMatchObject({ authRequired: true, actor: 'rev@example.test', role: 'reviewer' });
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } })).statusCode).toBe(200);
    // Reviewer, not editor.
    expect((await app.inject({ method: 'POST', url: '/api/projects', headers: { cookie }, payload: { name: 'x' } })).statusCode).toBe(403);
    const audit = await t.db.query("SELECT actor, details FROM audit_events WHERE action = 'session.sign_in' ORDER BY id DESC LIMIT 1");
    expect(audit.rows[0]).toMatchObject({ actor: 'rev@example.test', details: { method: 'oidc', role: 'reviewer' } });

    await app.inject({ method: 'DELETE', url: '/api/session', headers: { cookie } });
    expect((await app.inject({ method: 'GET', url: '/api/projects', headers: { cookie } })).statusCode).toBe(401);
  });

  it('refuses users whose groups map to no role, replayed callbacks, bad state and forged tokens', async () => {
    const none = await signIn({ sub: 'u-2', email: 'guest@example.test', groups: ['contractors'] });
    expect(none.statusCode).toBe(302);
    expect(String(none.headers.location)).toMatch(/^\/\?sso_error=/);
    expect(decodeURIComponent(String(none.headers.location))).toMatch(/map to a role/);
    expect(sessionCookie(none)).toBeUndefined();

    // A callback without the pending-login cookie (or with another browser's) is refused.
    const start = await app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
    const cb = idp.approve(String(start.headers.location), { sub: 'u-3', email: 'a@example.test', groups: ['staff'] });
    const noCookie = await app.inject({ method: 'GET', url: cb });
    expect(decodeURIComponent(String(noCookie.headers.location))).toMatch(/expired or was started in another browser/);
    const other = await app.inject({ method: 'GET', url: '/api/auth/oidc/login' });
    const wrongState = await app.inject({ method: 'GET', url: cb, headers: { cookie: String(other.headers['set-cookie']).split(';')[0] } });
    expect(decodeURIComponent(String(wrongState.headers.location))).toMatch(/state/);

    // An ID token for another client or with the wrong nonce is rejected.
    idp.tamper = { aud: 'someone-else' };
    expect(decodeURIComponent(String((await signIn({ sub: 'u-4', groups: ['staff'] })).headers.location))).toMatch(/another client/);
    idp.tamper = { nonce: 'replayed' };
    expect(decodeURIComponent(String((await signIn({ sub: 'u-5', groups: ['staff'] })).headers.location))).toMatch(/nonce/);
    idp.tamper = { exp: Math.floor(Date.now() / 1000) - 3600 };
    expect(decodeURIComponent(String((await signIn({ sub: 'u-6', groups: ['staff'] })).headers.location))).toMatch(/expired/);
  });

  it('ignores a returnTo that leaves the app', async () => {
    const done = await signIn({ sub: 'u-7', email: 'v@example.test', groups: ['staff'] }, 'https://evil.example/');
    expect(done.headers.location).toBe('/');
  });

  it('lets an expired SSO session lapse', async () => {
    const done = await signIn({ sub: 'u-8', email: 'late@example.test', groups: ['vr-admins'] });
    const cookie = sessionCookie(done)!;
    expect((await app.inject({ method: 'GET', url: '/api/tokens', headers: { cookie } })).statusCode).toBe(200);
    await t.db.query("UPDATE user_sessions SET expires_at = now() - interval '1 minute' WHERE actor = 'late@example.test'");
    expect((await app.inject({ method: 'GET', url: '/api/tokens', headers: { cookie } })).statusCode).toBe(401);
  });
});
