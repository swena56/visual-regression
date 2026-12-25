import { randomUUID } from 'node:crypto';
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
import { scopeAllows } from './security/scope.js';

export interface AppDeps {
  db: Db;
  store: ArtifactStore;
  config: Config;
  recorder: RecorderManager;
  /** Claude client for UI-prompt analysis; tests pass a stand-in. Defaults to one built from the environment. */
  aiClient?: import('@anthropic-ai/sdk').default;
}

/** Everything comes from this server. Inline styles are needed by React's style attributes and the code editor. */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:", "font-src 'self' data:",
  "worker-src 'self' blob:", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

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
  // Unique ids, so an error message leads to its log line across restarts and servers.
  const common = { logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024, genReqId: () => randomUUID().slice(0, 13) };
  // With TLS the instance wraps an https.Server; routes and hooks are identical, so it is typed as the plain instance.
  const app = (opts.https
    ? Fastify({ ...common, https: opts.https })
    : Fastify(common)) as unknown as FastifyInstance;

  app.addHook('onSend', async (req, reply) => {
    reply.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header('X-Request-Id', req.id);
    // Tell browsers to stay on HTTPS for this host.
    if (opts.https) reply.header('Strict-Transport-Security', 'max-age=15552000');
  });

  app.setErrorHandler((err, req, reply) => {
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
      console.error(`${new Date().toISOString()} [api] ${req.id} ${req.method} ${req.url.split('?')[0]}`, err);
      return reply.code(500).send({ error: 'internal_error', message: `internal error (request ${req.id}; the server log has the details)`, requestId: req.id });
    }
    return reply.code(status).send({ error: 'request_failed', message: (err as Error).message });
  });

  app.decorateRequest('actor', 'anonymous');
  app.decorateRequest('role', 'viewer');
  app.decorateRequest('projects', null);
  // Access control: every API route needs a role. Open local mode applies only until the first token exists.
  app.addHook('onRequest', async (req, reply) => {
    // The route that matched, not the address as written: the router also accepts /%61pi/… and /api/token%73.
    const url = req.routeOptions.url ?? req.url;
    if (!url.startsWith('/api/')) return;
    // In open local mode there is no cookie whose SameSite rule would stop another website from posting here.
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['sec-fetch-site'] === 'cross-site') {
      return reply.code(403).send({ error: 'forbidden', message: 'requests from other websites are not accepted' });
    }
    const required = requirementFor(req.method, url);
    if (required === 'public') return;
    const p = await resolvePrincipal(deps.db, req.headers, { ssoEnabled: !!deps.config.oidc });
    if (!p) return reply.code(401).send({ error: 'unauthorized', message: 'sign in with an API token' });
    if (!allows(p.role, required)) return reply.code(403).send({ error: 'forbidden', message: `this action needs the ${required} role` });
    req.actor = p.actor;
    req.role = p.role;
    req.projects = p.projects ?? null;
  });
  // A token limited to some projects. After the body is read, because some requests name what they are about there.
  app.addHook('preHandler', async (req, reply) => {
    if (!req.projects) return;
    const may = await scopeAllows(deps.db, req);
    if (may === 'unknown') return reply.code(403).send({ error: 'forbidden', message: 'this token is limited to some projects and cannot do this' });
    // The same answer as for something that does not exist.
    if (may === 'no') return reply.code(404).send({ error: 'request_failed', message: 'not found' });
  });

  registerApi(app, deps);

  if (existsSync(path.join(deps.config.staticDir, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: deps.config.staticDir, prefix: '/', wildcard: false, cacheControl: false,
      // Built files carry a hash of their content in their name; index.html names the current ones, so it is always checked.
      setHeaders: (res, file) => { void res.header('cache-control', file.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache'); },
    });
    app.setNotFoundHandler((req, reply) => {
      // A missing built file is an error. Answering with the page would hide it, for example in a tab left open during an upgrade.
      if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/assets/')) {
        return reply.type('text/html').sendFile('index.html');
      }
      return reply.code(404).send({ error: 'not_found' });
    });
  }
  return app;
}
