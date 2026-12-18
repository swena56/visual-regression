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
 *  - reviewer: approve/reject captures, promote and roll back references
 *  - admin:    everything above, plus tokens and retention
 */
export function requirementFor(method: string, url: string): Requirement {
  const p = url.split('?')[0];
  if (p === '/api/health' || p === '/api/session') return 'public';
  if (p.startsWith('/api/tokens') || p.startsWith('/api/retention')) return 'admin';
  if (method === 'GET' || method === 'HEAD') return 'viewer';
  if (p === '/api/captures/review' || p.startsWith('/api/promotions') || /^\/api\/references\/[^/]+\/rollback$/.test(p)) {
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
  /** True when no tokens exist yet: the server is in open local mode. */
  open: boolean;
}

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
  const r = await db.query<{ name: string; role: Role }>(
    'SELECT name, role FROM api_tokens WHERE token_hash = $1 AND revoked_at IS NULL',
    [hashToken(token)],
  );
  if (!r.rows[0]) return null;
  void db.query('UPDATE api_tokens SET last_used_at = now() WHERE token_hash = $1', [hashToken(token)]).catch(() => undefined);
  return { actor: r.rows[0].name, role: r.rows[0].role, open: false };
}

/** Resolves who is calling. Returns null when a token is required but missing or invalid. */
export async function resolvePrincipal(db: Db, headers: IncomingHttpHeaders): Promise<Principal | null> {
  const any = await db.query('SELECT 1 FROM api_tokens WHERE revoked_at IS NULL LIMIT 1');
  if (any.rowCount === 0) {
    const name = typeof headers['x-reviewer'] === 'string' && headers['x-reviewer'].trim() ? headers['x-reviewer'].trim().slice(0, 80) : 'local-reviewer';
    return { actor: name, role: 'admin', open: true };
  }
  const auth = headers.authorization;
  const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : undefined;
  const token = bearer || readCookie(headers, SESSION_COOKIE);
  if (!token) return null;
  return tokenPrincipal(db, token);
}
