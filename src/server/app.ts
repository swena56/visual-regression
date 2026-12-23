import { existsSync } from 'node:fs';
import { ensureSdkPackage } from './scripts/sdkPackage.js';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import { ZodError } from 'zod';
import type { Config } from './config.js';
import type { Db } from './db/index.js';
import type { ArtifactStore } from './storage/artifacts.js';
import type { RecorderManager } from './recorder/session.js';
import { registerApi } from './routes/api.js';
import { ConflictError, ValidationError } from './services/references.js';
import { PageListError } from './services/pages.js';
import { SecretsUnavailableError } from './security/secrets.js';
import { allows, requirementFor, resolvePrincipal } from './security/auth.js';

export interface AppDeps {
  db: Db;
  store: ArtifactStore;
  config: Config;
  recorder: RecorderManager;
  /** Claude client for UI-prompt analysis; tests pass a stand-in. Defaults to one built from the environment. */
  aiClient?: import('@anthropic-ai/sdk').default;
}

/** The first few problems as a sentence people can act on: "comparison.maxMismatchPct: Number must be ...". */
function describeIssues(err: ZodError): string {
  const shown = err.issues.slice(0, 3).map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message));
  const more = err.issues.length - shown.length;
  return shown.join('; ') + (more > 0 ? `; and ${more} more` : '');
}

/** Builds the Fastify app: API routes, error mapping, and the built client when present. */
export async function buildApp(
  deps: AppDeps,
  opts: { logger?: boolean; https?: { key: Buffer; cert: Buffer } } = {},
): Promise<FastifyInstance> {
  // Scripts import the SDK by package name; make sure SCRIPTS_DIR can resolve it.
  await ensureSdkPackage(deps.config.scriptsDir);
  // With TLS the instance wraps an https.Server; routes and hooks are identical, so it is typed as the plain instance.
  const app = (opts.https
    ? Fastify({ logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024, https: opts.https })
    : Fastify({ logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024 })) as unknown as FastifyInstance;

  if (opts.https) {
    // Tell browsers to stay on HTTPS for this host.
    app.addHook('onSend', async (_req, reply) => {
      reply.header('Strict-Transport-Security', 'max-age=15552000');
    });
  }

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: 'validation_failed', message: describeIssues(err), issues: err.issues });
    }
    if (err instanceof PageListError) {
      return reply.code(400).send({ error: 'invalid_pages', message: err.message, pages: err.pages });
    }
    if (err instanceof ValidationError) {
      return reply.code(400).send({ error: 'invalid_request', message: (err as Error).message });
    }
    if (err instanceof SecretsUnavailableError) {
      return reply.code(503).send({ error: 'secrets_unavailable', message: err.message });
    }
    if (err instanceof ConflictError) {
      return reply.code(409).send({ error: 'conflict', message: err.message, details: err.details });
    }
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) {
      console.error('[api]', err);
      return reply.code(500).send({ error: 'internal_error', message: 'internal error' });
    }
    return reply.code(status).send({ error: 'request_failed', message: (err as Error).message });
  });

  app.decorateRequest('actor', 'anonymous');
  app.decorateRequest('role', 'viewer');
  // Access control: every API route needs a role. Open local mode applies only until the first token exists.
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    const required = requirementFor(req.method, req.url);
    if (required === 'public') return;
    const p = await resolvePrincipal(deps.db, req.headers, { ssoEnabled: !!deps.config.oidc });
    if (!p) return reply.code(401).send({ error: 'unauthorized', message: 'sign in with an API token' });
    if (!allows(p.role, required)) return reply.code(403).send({ error: 'forbidden', message: `this action needs the ${required} role` });
    req.actor = p.actor;
    req.role = p.role;
  });

  registerApi(app, deps);

  if (existsSync(path.join(deps.config.staticDir, 'index.html'))) {
    await app.register(fastifyStatic, { root: deps.config.staticDir, prefix: '/', wildcard: false });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) {
        return reply.type('text/html').sendFile('index.html');
      }
      return reply.code(404).send({ error: 'not_found' });
    });
  }
  return app;
}
