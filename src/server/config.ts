import path from 'node:path';
import { oidcConfigFromEnv, type OidcConfig } from './security/oidc.js';

type Env = Record<string, string | undefined>;

/** Every problem found in the environment, so one restart is enough to fix them all. */
export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`invalid configuration:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
  }
}

/**
 * Runtime configuration. Everything that must survive restarts lives under DATA_DIR
 * (artifacts, scripts, temp files); the database holds all metadata. An empty variable counts as unset, which is
 * how docker compose passes one that is not set.
 */
export function loadConfig(env: Env) {
  const problems: string[] = [];
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      problems.push(`${name} must be a whole number from ${min} to ${max} (got "${raw}")`);
      return fallback;
    }
    return n;
  };
  const bool = (name: string, fallback: boolean): boolean => {
    const raw = env[name]?.trim().toLowerCase();
    if (!raw) return fallback;
    if (raw !== 'true' && raw !== 'false') problems.push(`${name} must be true or false (got "${raw}")`);
    return raw === 'true';
  };
  const url = (name: string): string | undefined => {
    const raw = env[name]?.trim().replace(/\/+$/, '');
    if (!raw) return undefined;
    if (!/^https?:\/\//.test(raw) || !URL.canParse(raw)) problems.push(`${name} must be a full http:// or https:// address (got "${raw}")`);
    return raw;
  };
  const oneOf = <T extends string>(name: string, values: readonly [T, ...T[]]): T => {
    const raw = env[name]?.trim().toLowerCase();
    if (!raw) return values[0];
    if (!values.includes(raw as T)) problems.push(`${name} must be ${values.join(' or ')} (got "${raw}")`);
    return raw as T;
  };
  // Not printed when it is wrong: for Slack and similar services the address itself is the password.
  const notifyWebhookUrl = env.NOTIFY_WEBHOOK_URL?.trim() || undefined;
  if (notifyWebhookUrl && (!/^https?:\/\//.test(notifyWebhookUrl) || !URL.canParse(notifyWebhookUrl) || new URL(notifyWebhookUrl).username || new URL(notifyWebhookUrl).password)) {
    problems.push('NOTIFY_WEBHOOK_URL must be a full http:// or https:// address without a user name');
  }
  const notifyWebhookSecret = env.NOTIFY_WEBHOOK_SECRET || undefined;
  if (notifyWebhookSecret && notifyWebhookSecret.length < 16) problems.push('NOTIFY_WEBHOOK_SECRET must be at least 16 characters');
  const timezone = env.DEFAULT_TIMEZONE || 'UTC';
  try { new Intl.DateTimeFormat('en', { timeZone: timezone }); } catch { problems.push(`DEFAULT_TIMEZONE is not a known time zone (got "${timezone}")`); }
  const databaseUrl = env.DATABASE_URL || 'postgres://vr:vr@localhost:5432/visual_regression';
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) problems.push('DATABASE_URL must start with postgres://');
  const tlsCertFile = env.TLS_CERT_FILE || undefined;
  const tlsKeyFile = env.TLS_KEY_FILE || undefined;
  if (!tlsCertFile !== !tlsKeyFile) problems.push('set both TLS_CERT_FILE and TLS_KEY_FILE to serve HTTPS');
  if (env.BACKUP_COPY_DIR && !env.BACKUP_DIR) problems.push('BACKUP_COPY_DIR needs BACKUP_DIR, which turns automatic backups on');
  const host = env.HOST || '127.0.0.1';

  const loaded = {
    host,
    port: int('PORT', 8765, 0, 65535),
    /** The address people reach the server on, when it differs from HOST (in a container HOST is always 0.0.0.0). */
    publishedHost: env.PUBLISHED_HOST || host,
    /** Accept running without any sign-in on an address other machines can reach. */
    allowOpenAccess: bool('ALLOW_OPEN_ACCESS', false),
    /** Address used in links sent to other systems (pull request checks, notifications). */
    publicUrl: url('PUBLIC_URL'),
    databaseUrl,
    dataDir: path.resolve(env.DATA_DIR || './data'),
    scriptsDir: env.SCRIPTS_DIR ? path.resolve(env.SCRIPTS_DIR) : path.resolve(env.DATA_DIR || './data', 'scripts'),
    workerConcurrency: int('WORKER_CONCURRENCY', 1, 1, 64),
    workerEnabled: bool('WORKER_ENABLED', true),
    chromiumPath: env.CHROMIUM_PATH || undefined,
    /** Identifies the browser build a reference was captured with. Pin it per deployment. */
    browserKey: env.BROWSER_KEY || 'chromium-pinned',
    /** Heartbeat older than this means the worker that claimed an item is presumed dead. Heartbeats come every 5 s. */
    orphanTimeoutMs: int('ORPHAN_TIMEOUT_MS', 60_000, 15_000, 3_600_000),
    /** How long a stopping server lets running scenarios finish before it hands them back to the queue. */
    shutdownGraceMs: int('SHUTDOWN_GRACE_MS', 5_000, 0, 600_000),
    /** Memory limit for the process that runs one scenario's script. The browser is separate. */
    scriptMemoryMb: int('SCRIPT_MEMORY_MB', 1024, 128, 32_768),
    /** Limit for a scenario's processes together: the script and its whole browser. 0 for none. Linux only, like the next one. */
    runMemoryMb: int('RUN_MEMORY_MB', 4096, 0, 1_048_576),
    /** Limit for the processor time of a scenario's processes together, in seconds. 0 for none. */
    runCpuSeconds: int('RUN_CPU_SECONDS', 0, 0, 86_400),
    /** How long one browser is kept open for the next scenario, so that it starts sooner. 0 for never. */
    warmBrowserMinutes: int('WARM_BROWSER_MINUTES', 10, 0, 1440),
    /** Keep scripts away from the server's files and processes with bubblewrap: when it works here, always, or never. */
    scriptSandbox: oneOf('SCRIPT_SANDBOX', ['auto', 'required', 'off']),
    /** Interactive recorder browsers open at the same time. */
    recorderMaxSessions: int('RECORDER_MAX_SESSIONS', 2, 1, 50),
    /** Attempts of one scenario run, counting only those that ended through no fault of the script. */
    maxItemAttempts: int('MAX_ITEM_ATTEMPTS', 2, 1, 10),
    /** Given to new projects that do not choose their own. */
    defaultTimezone: timezone,
    defaultLocale: env.DEFAULT_LOCALE || 'en-US',
    staticDir: path.resolve('dist/client'),
    /**
     * HTTPS: when both files are set the server listens with TLS on PORT. Generate a local
     * certificate with `npm run cert`, or point these at a real certificate (PEM).
     */
    tlsCertFile,
    tlsKeyFile,
    /** How often to check the certificate files for a renewal. */
    tlsReloadSeconds: int('TLS_RELOAD_SECONDS', 60, 5, 86_400),
    /** Optional plain-HTTP port that only redirects to HTTPS. Ignored unless TLS is on. */
    httpRedirectPort: env.HTTP_REDIRECT_PORT ? int('HTTP_REDIRECT_PORT', 0, 1, 65535) : undefined,
    /** Most Claude UI-prompt analyses per rolling 24 hours, across the server. 0 turns analysis off. */
    aiDailyLimit: int('AI_DAILY_LIMIT', 50, 0, 100_000),
    /** Single sign-on through any OpenID Connect provider (OIDC_ISSUER and friends). Null when not configured. */
    oidc: null as OidcConfig | null,
    /** Sign-in cookie gets the Secure flag. Defaults to on when TLS is on; COOKIE_SECURE overrides. */
    cookieSecure: bool('COOKIE_SECURE', Boolean(tlsCertFile && tlsKeyFile)),
    /** Posts commit statuses for runs that carry a commit. */
    githubToken: env.GITHUB_TOKEN || undefined,
    githubApiUrl: url('GITHUB_API_URL') ?? 'https://api.github.com',
    /** Where to send messages about problems. Off while empty. */
    notifyWebhookUrl,
    /** Signs each message, so the receiver can tell it came from here. */
    notifyWebhookSecret,
    /** `slack` sends only `{"text": ...}`, which Slack and Mattermost accept. */
    notifyFormat: oneOf('NOTIFY_FORMAT', ['json', 'slack']),
    /** Whose runs to report: those a schedule started, or all of them. */
    notifyRuns: oneOf('NOTIFY_RUNS', ['scheduled', 'all']),
    /** Hours between automatic clean-ups of old runs (projects with a retention period only). Off unless set, because it deletes. */
    retentionIntervalHours: int('RETENTION_INTERVAL_HOURS', 0, 0, 8760),
    /** Automatic backups: a folder, how often, and how many to keep. Off while BACKUP_DIR is empty. */
    backupDir: env.BACKUP_DIR ? path.resolve(env.BACKUP_DIR) : undefined,
    /** A second folder, on another disk or machine, that gets a copy of every automatic backup. */
    backupCopyDir: env.BACKUP_COPY_DIR ? path.resolve(env.BACKUP_COPY_DIR) : undefined,
    backupIntervalHours: int('BACKUP_INTERVAL_HOURS', 24, 1, 8760),
    backupKeep: int('BACKUP_KEEP', 7, 1, 1000),
  };
  int('OIDC_SESSION_HOURS', 8, 1, 720);
  try {
    loaded.oidc = oidcConfigFromEnv(env as NodeJS.ProcessEnv);
  } catch (err) {
    problems.push((err as Error).message);
  }
  if (problems.length) throw new ConfigError(problems);
  return loaded;
}

export type Config = ReturnType<typeof loadConfig>;
export const config = loadConfig(process.env);

const LOOPBACK = /^(localhost|127(\.\d+){3}|::1|\[::1\])$/i;

/** Why the server must not start without sign-in, or null when that is fine. */
export function openAccessProblem(c: Pick<Config, 'publishedHost' | 'allowOpenAccess'>, signInRequired: boolean): string | null {
  if (signInRequired || c.allowOpenAccess || LOOPBACK.test(c.publishedHost)) return null;
  return `refusing to start: no access token or single sign-on is set up, so anyone who can reach ${c.publishedHost} would be an administrator.\n`
    + 'Create a token first (npm run token -- create <name> admin), set up OIDC_ISSUER, or set ALLOW_OPEN_ACCESS=true to accept this.';
}
