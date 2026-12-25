import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import { audit, ValidationError } from '../services/references.js';
import { createHash } from 'node:crypto';
import {
  generateSessionSecret, generateToken, hashToken, readCookie, resolvePrincipal, ROLES, SESSION_COOKIE, SESSION_MAX_AGE_S,
  SSO_SESSION_PREFIX, TOKEN_USABLE, tokenPrincipal,
} from '../security/auth.js';
import { displayName, OidcProvider, openPending, roleFor, sealPending, type OidcConfig } from '../security/oidc.js';

/** Session and token administration. Only admins can manage tokens (enforced in the request hook). */
export function registerAuthRoutes(app: FastifyInstance, deps: { db: Db; cookieSecure: boolean; oidc?: OidcConfig | null }): void {
  const { db, cookieSecure } = deps;
  const secureAttr = cookieSecure ? '; Secure' : '';
  const oidc = deps.oidc ?? null;
  const provider = oidc ? new OidcProvider(oidc) : null;
  const sso = { enabled: !!oidc, loginUrl: oidc ? '/api/auth/oidc/login' : null };
  const sessionCookie = (value: string, maxAge: number) =>
    `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secureAttr}`;

  app.get('/api/session', async (req) => {
    const p = await resolvePrincipal(db, req.headers, { ssoEnabled: !!oidc });
    if (!p) return { authRequired: true, actor: null, role: null, sso };
    return { authRequired: !p.open, actor: p.actor, role: p.role, expiresAt: p.expiresAt ?? null, sso };
  });

  app.post('/api/session', async (req, reply) => {
    const body = z.object({ token: z.string().min(10).max(200) }).parse(req.body);
    const p = await tokenPrincipal(db, body.token);
    if (!p) return reply.code(401).send({ error: 'unauthorized', message: 'token is invalid, revoked or expired' });
    // The cookie never outlives the token.
    const maxAge = p.expiresAt
      ? Math.max(1, Math.min(SESSION_MAX_AGE_S, Math.floor((p.expiresAt.getTime() - Date.now()) / 1000)))
      : SESSION_MAX_AGE_S;
    reply.header('Set-Cookie', sessionCookie(body.token, maxAge));
    await audit(db, p.actor, 'session.sign_in', p.actor, { method: 'token', role: p.role });
    return { actor: p.actor, role: p.role, expiresAt: p.expiresAt ?? null };
  });

  app.delete('/api/session', async (req, reply) => {
    const current = readCookie(req.headers, SESSION_COOKIE);
    if (current?.startsWith(SSO_SESSION_PREFIX)) {
      await db.query('DELETE FROM user_sessions WHERE token_hash = $1', [hashToken(current)]);
    }
    reply.header('Set-Cookie', sessionCookie('', 0));
    return { ok: true };
  });

  // ---------- Single sign-on (OpenID Connect) ----------
  const PENDING_COOKIE = 'vr_oidc';
  const pendingCookie = (value: string, maxAge: number) =>
    `${PENDING_COOKIE}=${value}; Path=/api/auth/oidc; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureAttr}`;
  const stateKey = () => {
    const secret = process.env.SECRET_KEY;
    if (!secret || secret.length < 16) throw new Error('single sign-on needs SECRET_KEY (16+ characters)');
    return createHash('sha256').update(`vr-oidc-state\0${secret}`).digest('hex');
  };

  app.get('/api/auth/oidc/login', async (req, reply) => {
    if (!provider) return reply.code(404).send({ error: 'not_found', message: 'single sign-on is not configured' });
    const { returnTo } = z.object({ returnTo: z.string().max(500).optional() }).parse(req.query);
    const { url, pending } = await provider.authorizationRequest(returnTo);
    reply.header('Set-Cookie', pendingCookie(sealPending(pending, stateKey()), 600));
    return reply.redirect(url, 302);
  });

  app.get('/api/auth/oidc/callback', async (req, reply) => {
    if (!provider || !oidc) return reply.code(404).send({ error: 'not_found', message: 'single sign-on is not configured' });
    const q = req.query as Record<string, string | undefined>;
    const fail = (message: string) => {
      reply.header('Set-Cookie', pendingCookie('', 0));
      return reply.redirect(`/?sso_error=${encodeURIComponent(message)}`, 302);
    };
    if (q.error) return fail(`the provider reported: ${q.error_description ?? q.error}`);
    const pending = openPending(readCookie(req.headers, PENDING_COOKIE), stateKey());
    if (!pending) return fail('the sign-in expired or was started in another browser; try again');
    if (!q.state || q.state !== pending.state) return fail('the sign-in state does not match; try again');
    if (!q.code) return fail('the provider sent no sign-in code');
    let claims: Record<string, unknown>;
    try {
      claims = await provider.complete(q.code, pending);
    } catch (err) {
      req.log.warn({ err }, 'OIDC sign-in failed');
      return fail((err as Error).message);
    }
    const actor = displayName(oidc, claims);
    const role = roleFor(oidc, claims);
    if (!role) {
      await audit(db, actor, 'session.sign_in_refused', String(claims.sub ?? ''), { method: 'oidc', reason: 'no role mapping' });
      return fail(`${actor} signed in, but none of their ${oidc.roleClaim} map to a role here; ask an administrator`);
    }
    const secret = generateSessionSecret();
    await withTx(db, async (tx) => {
      await tx.query("DELETE FROM user_sessions WHERE expires_at < now() - interval '1 day'");
      await tx.query(
        `INSERT INTO user_sessions (token_hash, actor, role, method, subject, expires_at)
         VALUES ($1, $2, $3, 'oidc', $4, now() + $5::int * interval '1 hour')`,
        [hashToken(secret), actor, role, String(claims.sub ?? ''), oidc.sessionHours]);
      await audit(tx, actor, 'session.sign_in', String(claims.sub ?? ''), { method: 'oidc', role });
    });
    reply.header('Set-Cookie', [pendingCookie('', 0), sessionCookie(secret, oidc.sessionHours * 3600)]);
    return reply.redirect(pending.returnTo, 302);
  });

  app.get('/api/tokens', async () => {
    const r = await db.query(
      `SELECT id, name, role, created_by, created_at, last_used_at, revoked_at, expires_at,
              (SELECT array_agg(COALESCE(p.name, '(deleted)') ORDER BY p.name) FROM unnest(project_ids) x LEFT JOIN projects p ON p.id = x) AS projects,
              (expires_at IS NOT NULL AND expires_at <= now()) AS expired
       FROM api_tokens ORDER BY created_at DESC`,
    );
    return r.rows;
  });

  app.post('/api/tokens', async (req, reply) => {
    const body = z.object({
      name: z.string().trim().min(1).max(80),
      role: z.enum(ROLES),
      /** Omit for a token that does not expire. */
      expiresInDays: z.number().int().min(1).max(3650).optional(),
      /** Limits the token to these projects. */
      projectIds: z.array(z.string().uuid()).min(1).max(100).optional(),
    }).parse(req.body);
    if (body.projectIds && body.role === 'admin') throw new ValidationError('an admin token manages the whole server, so it cannot be limited to projects');
    const token = generateToken();
    const row = await withTx(db, async (tx) => {
      // The first token turns sign-in on. If it could not manage access, no one could, except on the server itself.
      if (!oidc && body.role !== 'admin' && !(await tx.query('SELECT 1 FROM api_tokens LIMIT 1')).rowCount) {
        throw new ValidationError('the first token has to be an admin token, because creating it requires everyone to sign in');
      }
      if (body.projectIds && (await tx.query('SELECT 1 FROM projects WHERE id = ANY($1::uuid[])', [body.projectIds])).rowCount !== new Set(body.projectIds).size) {
        throw new ValidationError('one of these projects does not exist');
      }
      const r = await tx.query(
        `INSERT INTO api_tokens (name, role, token_hash, created_by, expires_at, project_ids)
         VALUES ($1, $2, $3, $4, CASE WHEN $5::int IS NULL THEN NULL ELSE now() + $5::int * interval '1 day' END, $6)
         RETURNING id, name, role, created_at, expires_at`,
        [body.name, body.role, hashToken(token), req.actor, body.expiresInDays ?? null, body.projectIds ?? null],
      ).catch((err: { code?: string }) => {
        if (err.code === '23505') throw new ValidationError(`a token named "${body.name}" already exists`);
        throw err;
      });
      await audit(tx, req.actor, 'token.create', r.rows[0].id, { name: body.name, role: body.role, expiresInDays: body.expiresInDays ?? null, ...(body.projectIds ? { projectIds: body.projectIds } : {}) });
      return r.rows[0];
    });
    reply.code(201);
    // The raw token is shown once. Only its hash is stored.
    return { ...row, token };
  });

  app.delete('/api/tokens/:id', async (req) => {
    const { id } = req.params as { id: string };
    return withTx(db, async (tx) => {
      const target = await tx.query<{ name: string; role: string; revoked_at: string | null }>(
        'SELECT name, role, revoked_at FROM api_tokens WHERE id = $1 FOR UPDATE', [id]);
      if (!target.rows[0]) throw Object.assign(new Error('not found'), { statusCode: 404 });
      if (target.rows[0].revoked_at) return { ok: true };
      if (target.rows[0].role === 'admin') {
        const left = await tx.query(`SELECT count(*)::int AS n FROM api_tokens WHERE role = 'admin' AND ${TOKEN_USABLE} AND id <> $1`, [id]);
        if (left.rows[0].n === 0) throw new ValidationError('cannot revoke the last active admin token');
      }
      await tx.query('UPDATE api_tokens SET revoked_at = now() WHERE id = $1', [id]);
      await audit(tx, req.actor, 'token.revoke', id, { name: target.rows[0].name });
      return { ok: true };
    });
  });
}
