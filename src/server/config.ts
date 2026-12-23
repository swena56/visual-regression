import path from 'node:path';
import { oidcConfigFromEnv, type OidcConfig } from './security/oidc.js';

const env = process.env;

/**
 * Runtime configuration. Everything that must survive restarts lives under DATA_DIR
 * (artifacts, scripts, temp files); the database holds all metadata.
 */
export const config = {
  host: env.HOST ?? '127.0.0.1',
  port: Number(env.PORT ?? 8765),
  databaseUrl: env.DATABASE_URL ?? 'postgres://vr:vr@localhost:5432/visual_regression',
  dataDir: path.resolve(env.DATA_DIR ?? './data'),
  scriptsDir: path.resolve(env.SCRIPTS_DIR ?? env.DATA_DIR ?? './data', env.SCRIPTS_DIR ? '' : 'scripts'),
  workerConcurrency: Math.max(1, Number(env.WORKER_CONCURRENCY ?? 1)),
  workerEnabled: env.WORKER_ENABLED !== 'false',
  chromiumPath: env.CHROMIUM_PATH || undefined,
  /** Identifies the browser build a reference was captured with. Pin it per deployment. */
  browserKey: env.BROWSER_KEY ?? 'chromium-pinned',
  /** Heartbeat older than this means the worker that claimed an item is presumed dead. */
  orphanTimeoutMs: Number(env.ORPHAN_TIMEOUT_MS ?? 60_000),
  maxItemAttempts: 2,
  /** Used when a project does not define its own timezone/locale. */
  defaultTimezone: env.DEFAULT_TIMEZONE ?? 'UTC',
  defaultLocale: env.DEFAULT_LOCALE ?? 'en-US',
  staticDir: path.resolve('dist/client'),
  /**
   * HTTPS: when both files are set the server listens with TLS on PORT. Generate a local
   * certificate with `npm run cert`, or point these at a real certificate (PEM).
   */
  tlsCertFile: env.TLS_CERT_FILE || undefined,
  tlsKeyFile: env.TLS_KEY_FILE || undefined,
  /** How often to check the certificate files for a renewal. */
  tlsReloadSeconds: Math.max(5, Number(env.TLS_RELOAD_SECONDS ?? 60)),
  /** Optional plain-HTTP port that only redirects to HTTPS. Ignored unless TLS is on. */
  httpRedirectPort: env.HTTP_REDIRECT_PORT ? Number(env.HTTP_REDIRECT_PORT) : undefined,
  /** Sign-in cookie gets the Secure flag. Defaults to on when TLS is on; COOKIE_SECURE overrides. */
  /** Most Claude UI-prompt analyses per rolling 24 hours, across the server. 0 turns analysis off. */
  aiDailyLimit: Math.max(0, Number(env.AI_DAILY_LIMIT ?? 50)),
  /** Single sign-on through any OpenID Connect provider (OIDC_ISSUER and friends). Null when not configured. */
  oidc: oidcConfigFromEnv(env) as OidcConfig | null,
  cookieSecure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : Boolean(env.TLS_CERT_FILE && env.TLS_KEY_FILE),
};

export type Config = typeof config;
