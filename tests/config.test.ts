import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, openAccessProblem } from '../src/server/config.js';

const problems = (env: Record<string, string>) => {
  try { loadConfig(env); return []; } catch (err) { return (err as ConfigError).problems; }
};

describe('configuration', () => {
  it('starts with nothing set, and treats empty variables as unset', () => {
    expect(loadConfig({})).toMatchObject({ port: 8765, workerConcurrency: 1, workerEnabled: true, cookieSecure: false });
    expect(loadConfig({ WORKER_CONCURRENCY: '', COOKIE_SECURE: '', TLS_CERT_FILE: '', DEFAULT_TIMEZONE: '' })).toMatchObject({ workerConcurrency: 1, defaultTimezone: 'UTC' });
  });

  it('reports every bad value at once instead of quietly running without workers', () => {
    expect(problems({
      WORKER_CONCURRENCY: 'two', PORT: '99999', COOKIE_SECURE: 'yes', DEFAULT_TIMEZONE: 'Mars/Base', TLS_CERT_FILE: '/c.pem',
      PUBLIC_URL: 'vr.example.com', OIDC_ISSUER: 'https://idp', DATABASE_URL: 'mysql://x', OIDC_SESSION_HOURS: 'long',
    }).map((p) => p.split(' ')[0]).sort()).toEqual(
      ['COOKIE_SECURE', 'DATABASE_URL', 'DEFAULT_TIMEZONE', 'OIDC_ISSUER', 'OIDC_SESSION_HOURS', 'PORT', 'PUBLIC_URL', 'WORKER_CONCURRENCY', 'set'].sort());
  });

  it('never prints the notification address, which can be a password', () => {
    const bad = problems({ NOTIFY_WEBHOOK_URL: 'hooks.example.test/T0/very-secret', NOTIFY_WEBHOOK_SECRET: 'short', NOTIFY_FORMAT: 'teams', NOTIFY_RUNS: 'none' });
    expect(bad.map((p) => p.split(' ')[0])).toEqual(['NOTIFY_WEBHOOK_URL', 'NOTIFY_WEBHOOK_SECRET', 'NOTIFY_FORMAT', 'NOTIFY_RUNS']);
    expect(bad.join()).not.toContain('very-secret');
    expect(problems({ NOTIFY_WEBHOOK_URL: 'https://user:very-secret@hooks.example.test' })).toHaveLength(1);
    expect(loadConfig({})).toMatchObject({ notifyWebhookUrl: undefined, notifyFormat: 'json', notifyRuns: 'scheduled' });
  });

  it('refuses open access on an address others can reach, unless told otherwise', () => {
    const c = (env: Record<string, string>) => loadConfig(env);
    expect(openAccessProblem(c({}), false)).toBeNull();
    expect(openAccessProblem(c({ HOST: '0.0.0.0' }), false)).toContain('refusing to start');
    expect(openAccessProblem(c({ HOST: '0.0.0.0' }), true)).toBeNull();
    expect(openAccessProblem(c({ HOST: '0.0.0.0', ALLOW_OPEN_ACCESS: 'true' }), false)).toBeNull();
    // docker compose: the server listens on every address inside the container, but is published on localhost only.
    expect(openAccessProblem(c({ HOST: '0.0.0.0', PUBLISHED_HOST: '127.0.0.1' }), false)).toBeNull();
    expect(openAccessProblem(c({ HOST: '0.0.0.0', PUBLISHED_HOST: '0.0.0.0' }), false)).toContain('refusing to start');
  });
});
