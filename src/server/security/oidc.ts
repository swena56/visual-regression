import { createHash, createHmac, createPublicKey, constants, randomBytes, timingSafeEqual, verify, type JsonWebKey } from 'node:crypto';
import { ROLES, type Role } from './auth.js';

/**
 * Generic OpenID Connect sign-in (authorization code flow with PKCE). Works with any standard provider
 * (Microsoft Entra ID, Google, Okta, Auth0, Keycloak, Authentik, GitLab, ...): the provider is configuration,
 * not code. The server is the OIDC client; the browser never sees the client secret or the provider's tokens.
 */
export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  /** Public URL of /api/auth/oidc/callback, exactly as registered with the provider. */
  redirectUrl: string;
  scopes: string;
  /** ID-token claim holding group or role names (string or array). */
  roleClaim: string;
  /** Claim value to role, first match wins. `*` matches any signed-in user. */
  roleMap: { value: string; role: Role }[];
  /** Claim used for the reviewer name in the audit trail; falls back to email, preferred_username, sub. */
  nameClaim: string;
  /** Hours a sign-in lasts. */
  sessionHours: number;
}

export function oidcConfigFromEnv(env: NodeJS.ProcessEnv): OidcConfig | null {
  const issuer = env.OIDC_ISSUER?.trim();
  if (!issuer) return null;
  const clientId = env.OIDC_CLIENT_ID?.trim();
  const redirectUrl = env.OIDC_REDIRECT_URL?.trim();
  if (!clientId || !redirectUrl) throw new Error('OIDC_ISSUER needs OIDC_CLIENT_ID and OIDC_REDIRECT_URL as well');
  return {
    issuer: issuer.replace(/\/+$/, ''),
    clientId,
    clientSecret: env.OIDC_CLIENT_SECRET || undefined,
    redirectUrl,
    scopes: env.OIDC_SCOPES?.trim() || 'openid email profile',
    roleClaim: env.OIDC_ROLE_CLAIM?.trim() || 'groups',
    roleMap: parseRoleMap(env.OIDC_ROLE_MAP ?? ''),
    nameClaim: env.OIDC_NAME_CLAIM?.trim() || 'email',
    sessionHours: Math.min(24 * 30, Math.max(1, Number(env.OIDC_SESSION_HOURS ?? 8))),
  };
}

/** Parses `vr-admins=admin, vr-reviewers=reviewer, *=viewer`. */
export function parseRoleMap(raw: string): { value: string; role: Role }[] {
  return raw.split(',').map((s) => s.trim()).filter(Boolean).map((entry) => {
    const i = entry.lastIndexOf('=');
    if (i <= 0) throw new Error(`OIDC_ROLE_MAP entry "${entry}" must look like value=role`);
    const value = entry.slice(0, i).trim();
    const role = entry.slice(i + 1).trim() as Role;
    if (!ROLES.includes(role)) throw new Error(`OIDC_ROLE_MAP entry "${entry}": role must be one of ${ROLES.join(', ')}`);
    return { value, role };
  });
}

/** The role for a set of ID-token claims, or null when no entry matches (sign-in is refused). */
export function roleFor(cfg: Pick<OidcConfig, 'roleClaim' | 'roleMap'>, claims: Record<string, unknown>): Role | null {
  const raw = claims[cfg.roleClaim];
  const values = Array.isArray(raw) ? raw.map(String) : raw == null ? [] : [String(raw)];
  for (const m of cfg.roleMap) if (m.value === '*' || values.includes(m.value)) return m.role;
  return null;
}

export function displayName(cfg: Pick<OidcConfig, 'nameClaim'>, claims: Record<string, unknown>): string {
  for (const k of [cfg.nameClaim, 'email', 'preferred_username', 'name', 'sub']) {
    const v = claims[k];
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 80);
  }
  return 'oidc-user';
}

// ---------- Provider metadata and keys ----------

interface Discovery { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; end_session_endpoint?: string }
type Fetch = typeof fetch;

export class OidcProvider {
  private discovery?: { at: number; value: Discovery };
  private jwks?: { at: number; keys: (JsonWebKey & { kid?: string; alg?: string; use?: string })[] };

  constructor(readonly cfg: OidcConfig, private readonly http: Fetch = fetch, private readonly cacheMs = 60 * 60_000) {}

  async metadata(): Promise<Discovery> {
    if (this.discovery && Date.now() - this.discovery.at < this.cacheMs) return this.discovery.value;
    const res = await this.http(`${this.cfg.issuer}/.well-known/openid-configuration`);
    if (!res.ok) throw new Error(`OIDC discovery failed: HTTP ${res.status}`);
    const value = await res.json() as Discovery;
    if (value.issuer?.replace(/\/+$/, '') !== this.cfg.issuer) throw new Error(`OIDC discovery issuer "${value.issuer}" does not match OIDC_ISSUER`);
    for (const k of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
      if (typeof value[k] !== 'string') throw new Error(`OIDC discovery has no ${k}`);
    }
    this.discovery = { at: Date.now(), value };
    return value;
  }

  private async key(kid: string | undefined, alg: string) {
    const load = async (force: boolean) => {
      if (!force && this.jwks && Date.now() - this.jwks.at < this.cacheMs) return this.jwks.keys;
      const res = await this.http((await this.metadata()).jwks_uri);
      if (!res.ok) throw new Error(`OIDC key set fetch failed: HTTP ${res.status}`);
      const body = await res.json() as { keys?: unknown[] };
      this.jwks = { at: Date.now(), keys: (body.keys ?? []) as never };
      return this.jwks.keys;
    };
    const pick = (keys: NonNullable<typeof this.jwks>['keys']) =>
      keys.find((k) => (kid ? k.kid === kid : true) && (!k.use || k.use === 'sig') && (!k.alg || k.alg === alg));
    // A key id we have not seen usually means the provider rotated keys: fetch the set again once.
    const jwk = pick(await load(false)) ?? pick(await load(true));
    if (!jwk) throw new Error(`no signing key${kid ? ` "${kid}"` : ''} in the provider's key set`);
    return createPublicKey({ key: jwk, format: 'jwk' });
  }

  /** The URL to send the browser to, and the values to keep (in a signed cookie) until the callback. */
  async authorizationRequest(returnTo = '/'): Promise<{ url: string; pending: PendingLogin }> {
    const meta = await this.metadata();
    const pending: PendingLogin = {
      state: randomBytes(16).toString('base64url'),
      nonce: randomBytes(16).toString('base64url'),
      verifier: randomBytes(32).toString('base64url'),
      returnTo: safeReturnTo(returnTo),
      exp: Date.now() + 10 * 60_000,
    };
    const url = new URL(meta.authorization_endpoint);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: this.cfg.clientId,
      redirect_uri: this.cfg.redirectUrl,
      scope: this.cfg.scopes,
      state: pending.state,
      nonce: pending.nonce,
      code_challenge: createHash('sha256').update(pending.verifier).digest('base64url'),
      code_challenge_method: 'S256',
    }).toString();
    return { url: url.toString(), pending };
  }

  /** Exchanges the code for tokens and returns the verified ID-token claims. */
  async complete(code: string, pending: PendingLogin): Promise<Record<string, unknown>> {
    const meta = await this.metadata();
    const form = new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: this.cfg.redirectUrl, code_verifier: pending.verifier,
    });
    const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
    if (this.cfg.clientSecret) {
      const enc = (s: string) => encodeURIComponent(s);
      headers.authorization = `Basic ${Buffer.from(`${enc(this.cfg.clientId)}:${enc(this.cfg.clientSecret)}`).toString('base64')}`;
    } else {
      form.set('client_id', this.cfg.clientId);
    }
    const res = await this.http(meta.token_endpoint, { method: 'POST', headers, body: form.toString() });
    const body = await res.json().catch(() => ({})) as { id_token?: string; error?: string; error_description?: string };
    if (!res.ok || !body.id_token) {
      throw new Error(`the provider refused the sign-in code: ${body.error_description ?? body.error ?? `HTTP ${res.status}`}`);
    }
    return this.verifyIdToken(body.id_token, pending.nonce, meta.issuer);
  }

  async verifyIdToken(jwt: string, nonce: string, issuer: string): Promise<Record<string, unknown>> {
    const parts = jwt.split('.');
    if (parts.length !== 3) throw new Error('the ID token is not a signed JWT');
    const [h, p, s] = parts;
    const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as { alg?: string; kid?: string };
    const alg = header.alg ?? '';
    const spec = ALGS[alg];
    if (!spec) throw new Error(`ID token algorithm "${alg}" is not supported`);
    const key = await this.key(header.kid, alg);
    const ok = verify(spec.hash, Buffer.from(`${h}.${p}`), { key, ...spec.opts }, Buffer.from(s, 'base64url'));
    if (!ok) throw new Error('the ID token signature is invalid');
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as Record<string, unknown>;
    const now = Math.floor(Date.now() / 1000);
    const skew = 120;
    if (String(claims.iss).replace(/\/+$/, '') !== issuer.replace(/\/+$/, '')) throw new Error('the ID token is from another issuer');
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.cfg.clientId)) throw new Error('the ID token is for another client');
    if (aud.length > 1 && claims.azp !== undefined && claims.azp !== this.cfg.clientId) throw new Error('the ID token was issued to another party');
    if (typeof claims.exp !== 'number' || claims.exp + skew < now) throw new Error('the ID token has expired');
    if (typeof claims.iat === 'number' && claims.iat - skew > now) throw new Error('the ID token is issued in the future');
    if (claims.nonce !== nonce) throw new Error('the ID token nonce does not match this sign-in');
    return claims;
  }
}

const ALGS: Record<string, { hash: string; opts: Record<string, unknown> }> = {
  RS256: { hash: 'sha256', opts: {} },
  RS384: { hash: 'sha384', opts: {} },
  RS512: { hash: 'sha512', opts: {} },
  PS256: { hash: 'sha256', opts: { padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 } },
  ES256: { hash: 'sha256', opts: { dsaEncoding: 'ieee-p1363' } },
  ES384: { hash: 'sha384', opts: { dsaEncoding: 'ieee-p1363' } },
};

// ---------- The pending sign-in, kept in a signed cookie between redirect and callback ----------

export interface PendingLogin { state: string; nonce: string; verifier: string; returnTo: string; exp: number }

/** Only same-app hash routes: never an absolute URL, so the callback cannot be used as an open redirect. */
function safeReturnTo(r: string): string {
  return /^\/(#\/[\w\-/?=&%.]*)?$/.test(r) ? r : '/';
}

export function sealPending(p: PendingLogin, secret: string): string {
  const body = Buffer.from(JSON.stringify(p)).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

export function openPending(value: string | undefined, secret: string): PendingLogin | null {
  if (!value) return null;
  const [body, mac] = value.split('.');
  if (!body || !mac) return null;
  const want = Buffer.from(createHmac('sha256', secret).update(body).digest('base64url'));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PendingLogin;
    return p.exp > Date.now() ? p : null;
  } catch {
    return null;
  }
}
