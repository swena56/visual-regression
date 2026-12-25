import { createHash, randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { Db } from '../db/index.js';

export const ROLES = ['viewer', 'editor', 'reviewer', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export type Requirement = 'public' | Role;

declare module 'fastify' {
  interface FastifyRequest {
    actor: string;
    role: Role;
  }
}

export const SESSION_COOKIE = 'vr_session';
export const SESSION_MAX_AGE_S = 8 * 60 * 60;

export function generateToken(): string {
  return `vrt_${randomBytes(32).toString('base64url')}`;
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Role model:
 *  - viewer:   read everything (runs, captures, references, artifacts, dashboard)
 *  - editor:   scenarios, scripts, settings, runs, schedules, recorder, export
 *  - reviewer: approve/reject captures, ignore areas, set limits, set checkpoints aside, promote, roll back and retire references
 *  - admin:    everything above, plus tokens, notifications, retention and deleting projects and scenarios
 */
export function requirementFor(method: string, url: string): Requirement {
  const p = url.split('?')[0];
  if (p === '/api/health' || p === '/api/live' || p === '/api/session' || p === '/api/auth/oidc/login' || p === '/api/auth/oidc/callback') return 'public';
  if (p.startsWith('/api/tokens') || p.startsWith('/api/retention') || p.startsWith('/api/maintenance') || p.startsWith('/api/notifications')) return 'admin';
  if (method === 'DELETE' && /^\/api\/(projects|scenarios)\/[^/]+\/?$/.test(p)) return 'admin';
  if (method === 'GET' || method === 'HEAD') return 'viewer';
  // Anyone who can read a capture can build the quick prompt; the route itself limits Claude analysis by role.
  if (/^\/api\/captures\/[^/]+\/ui-prompt$/.test(p)) return 'viewer';
  if (/^\/api\/captures\/[^/]+\/(limits|aside)$/.test(p)) return 'reviewer';
  if (/^\/api\/captures\/[^/]+\/ignored-areas$/.test(p) || p.startsWith('/api/ignored-areas/')) return 'reviewer';
  if (p === '/api/captures/review' || p.startsWith('/api/promotions') || p === '/api/references/retirement' || /^\/api\/references\/[^/]+\/rollback$/.test(p)) {
    return 'reviewer';
  }
  return 'editor';
}

export function allows(role: Role, required: Requirement): boolean {
  if (required === 'public') return true;
  return role === 'admin' || role === required || required === 'viewer';
}

export interface Principal {
  actor: string;
  role: Role;
  /** The projects the token is limited to; null for all. */
  projects?: string[] | null;
  /** True when no tokens exist yet: the server is in open local mode. */
  open: boolean;
  /** When the token stops working, if it expires. */
  expiresAt?: Date | null;
}

/** SQL condition for a token that can sign in: not revoked and not expired. */
export const TOKEN_USABLE = '(revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()))';

export function readCookie(headers: IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return undefined;
}

export async function tokenPrincipal(db: Db, token: string): Promise<Principal | null> {
  const r = await db.query<{ name: string; role: Role; expires_at: Date | null; project_ids: string[] | null }>(
    `SELECT name, role, expires_at, project_ids FROM api_tokens WHERE token_hash = $1 AND ${TOKEN_USABLE}`,
    [hashToken(token)],
  );
  if (!r.rows[0]) return null;
  void db.query('UPDATE api_tokens SET last_used_at = now() WHERE token_hash = $1', [hashToken(token)]).catch(() => undefined);
  return { actor: r.rows[0].name, role: r.rows[0].role, projects: r.rows[0].project_ids, open: false, expiresAt: r.rows[0].expires_at };
}

/** Prefix of session secrets created by single sign-on (API tokens start with vrt_). */
export const SSO_SESSION_PREFIX = 'vrs_';

export function generateSessionSecret(): string {
  return `${SSO_SESSION_PREFIX}${randomBytes(32).toString('base64url')}`;
}

async function ssoPrincipal(db: Db, secret: string): Promise<Principal | null> {
  const r = await db.query<{ actor: string; role: Role; expires_at: Date }>(
    'SELECT actor, role, expires_at FROM user_sessions WHERE token_hash = $1 AND expires_at > now()', [hashToken(secret)]);
  return r.rows[0] ? { actor: r.rows[0].actor, role: r.rows[0].role, open: false, expiresAt: r.rows[0].expires_at } : null;
}

/**
 * Resolves who is calling. Returns null when sign-in is required but the caller has no valid token or session.
 * `ssoEnabled` turns access control on even before any API token exists.
 */
export async function resolvePrincipal(db: Db, headers: IncomingHttpHeaders, opts: { ssoEnabled?: boolean } = {}): Promise<Principal | null> {
  // Expired tokens still count: letting every token lapse must not open the server to anyone.
  const any = opts.ssoEnabled ? { rowCount: 1 } : await db.query('SELECT 1 FROM api_tokens WHERE revoked_at IS NULL LIMIT 1');
  if (any.rowCount === 0) {
    const name = typeof headers['x-reviewer'] === 'string' && headers['x-reviewer'].trim() ? headers['x-reviewer'].trim().slice(0, 80) : 'local-reviewer';
    return { actor: name, role: 'admin', open: true };
  }
  const auth = headers.authorization;
  const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : undefined;
  const token = bearer || readCookie(headers, SESSION_COOKIE);
  if (!token) return null;
  if (token.startsWith(SSO_SESSION_PREFIX)) return ssoPrincipal(db, token);
  return tokenPrincipal(db, token);
}
