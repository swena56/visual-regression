import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import { audit, ValidationError } from '../services/references.js';
import { generateToken, hashToken, resolvePrincipal, ROLES, SESSION_COOKIE, SESSION_MAX_AGE_S, tokenPrincipal } from '../security/auth.js';

/** Session and token administration. Only admins can manage tokens (enforced in the request hook). */
export function registerAuthRoutes(app: FastifyInstance, deps: { db: Db; cookieSecure: boolean }): void {
  const { db, cookieSecure } = deps;
  const secureAttr = cookieSecure ? '; Secure' : '';

  app.get('/api/session', async (req) => {
    const p = await resolvePrincipal(db, req.headers);
    if (!p) return { authRequired: true, actor: null, role: null };
    return { authRequired: !p.open, actor: p.actor, role: p.role };
  });

  app.post('/api/session', async (req, reply) => {
    const body = z.object({ token: z.string().min(10).max(200) }).parse(req.body);
    const p = await tokenPrincipal(db, body.token);
    if (!p) return reply.code(401).send({ error: 'unauthorized', message: 'token is invalid or revoked' });
    reply.header('Set-Cookie', `${SESSION_COOKIE}=${encodeURIComponent(body.token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MAX_AGE_S}${secureAttr}`);
    return { actor: p.actor, role: p.role };
  });

  app.delete('/api/session', async (_req, reply) => {
    reply.header('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureAttr}`);
    return { ok: true };
  });

  app.get('/api/tokens', async () => {
    const r = await db.query(
      `SELECT id, name, role, created_by, created_at, last_used_at, revoked_at
       FROM api_tokens ORDER BY created_at DESC`,
    );
    return r.rows;
  });

  app.post('/api/tokens', async (req, reply) => {
    const body = z.object({
      name: z.string().trim().min(1).max(80),
      role: z.enum(ROLES),
    }).parse(req.body);
    const token = generateToken();
    const row = await withTx(db, async (tx) => {
      const r = await tx.query(
        `INSERT INTO api_tokens (name, role, token_hash, created_by) VALUES ($1, $2, $3, $4)
         RETURNING id, name, role, created_at`,
        [body.name, body.role, hashToken(token), req.actor],
      ).catch((err: { code?: string }) => {
        if (err.code === '23505') throw new ValidationError(`a token named "${body.name}" already exists`);
        throw err;
      });
      await audit(tx, req.actor, 'token.create', r.rows[0].id, { name: body.name, role: body.role });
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
        const left = await tx.query("SELECT count(*)::int AS n FROM api_tokens WHERE role = 'admin' AND revoked_at IS NULL AND id <> $1", [id]);
        if (left.rows[0].n === 0) throw new ValidationError('cannot revoke the last active admin token');
      }
      await tx.query('UPDATE api_tokens SET revoked_at = now() WHERE id = $1', [id]);
      await audit(tx, req.actor, 'token.revoke', id, { name: target.rows[0].name });
      return { ok: true };
    });
  });
}
