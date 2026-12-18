import path from 'node:path';

const env = process.env;

/**
 * Runtime configuration. Everything that must survive restarts lives under DATA_DIR
 * (artifacts, scripts, temp files); the database holds all metadata.
 */
export const config = {
  host: env.HOST ?? '127.0.0.1',
  port: Number(env.PORT ?? 8080),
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
};

export type Config = typeof config;
