import type { FastifyInstance } from 'fastify';
import type { Page } from 'puppeteer';
import { z } from 'zod';
import { adviceFor, type FailureAdvice } from '../../shared/advice.js';
import { signedOut, signInWithProfile } from '../capture/login.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { findPages } from '../recorder/findPages.js';
import type { RecorderManager } from '../recorder/session.js';
import { visit } from '../recorder/visit.js';
import { decryptSecret } from '../security/secrets.js';
import { allowedHosts } from '../services/executionPolicy.js';
import { projectSetup } from '../services/setup.js';
import { ValidationError } from '../services/references.js';
import { withDefaults } from './schemas.js';

export interface VisitFailed { ok: false; message: string; advice: FailureAdvice | null }
const failed = (err: unknown): VisitFailed => {
  // A mistake in the request, or no free browser, is not a finding about the site.
  if (err instanceof ValidationError) throw err;
  const message = (err as Error).message.split('\n')[0].slice(0, 500);
  return { ok: false, message, advice: adviceFor(message) };
};

/** Short looks at a site while a project is set up. Nothing is stored, and nothing on the site is clicked except to sign in. */
export function registerVisitRoutes(app: FastifyInstance, deps: { db: Db; config: Config; recorder: RecorderManager }): void {
  const { db } = deps;

  app.post('/api/check-address', async (req) => {
    const body = z.object({ address: z.string().trim().min(1).max(2000), ignoreCertificateErrors: z.boolean().default(false) }).parse(req.body);
    if (!/^https?:\/\//i.test(body.address) || !URL.canParse(body.address)) throw new ValidationError('use a full web address that starts with http:// or https://');
    try {
      return await visit(deps, { anyCertificate: body.ignoreCertificateErrors, timeoutMs: 15_000 }, async (page) => {
        const started = Date.now();
        const res = await page.goto(body.address, { waitUntil: 'domcontentloaded' });
        return { ok: true as const, title: (await page.title()).slice(0, 200), url: page.url(), status: res?.status() ?? null, ms: Date.now() - started };
      });
    } catch (err) { return failed(err); }
  });

  /** A project's environment and, by name, one of its sign-in profiles with the password. */
  const target = async (id: string, environment: string, profileName?: string) => {
    const row = (await db.query('SELECT settings FROM projects WHERE id = $1', [z.string().uuid().parse(id)])).rows[0];
    if (!row) throw Object.assign(new Error('not found'), { statusCode: 404 });
    const settings = withDefaults(row.settings);
    const env = settings.environments[environment];
    if (!env) throw new ValidationError(`environment "${environment}" is not configured`);
    let signIn: ((page: Page) => Promise<void>) | undefined;
    if (profileName) {
      const profile = settings.authProfiles[profileName];
      if (!profile) throw new ValidationError(`there is no sign-in profile named "${profileName}"`);
      let password: string;
      try { password = decryptSecret(profile.passwordCipher); } catch { throw new ValidationError('the stored sign-in cannot be decrypted: check SECRET_KEY'); }
      signIn = async (page) => {
        await signInWithProfile(page, profile, password, env.baseUrl);
        // Restored cookies open nothing by themselves.
        if (page.url() === 'about:blank') await page.goto(env.baseUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForNetworkIdle({ idleTime: 500, timeout: 5000 }).catch(() => undefined);
        if (await signedOut(page, profile)) throw new Error('signed out: the page still asks to sign in');
      };
    }
    return { env, signIn, options: { anyCertificate: env.ignoreCertificateErrors, hosts: allowedHosts(settings, env.baseUrl) } };
  };

  app.post('/api/projects/:id/auth-profiles/:name/check', async (req) => {
    const { id, name } = req.params as { id: string; name: string };
    const { environment } = z.object({ environment: z.string().min(1) }).parse(req.body);
    const t = await target(id, environment, name);
    try {
      return await visit(deps, { ...t.options, timeoutMs: 45_000 }, async (page) => {
        await page.setViewport({ width: 1280, height: 800 });
        let problem: VisitFailed | null = null;
        try {
          await t.signIn!(page);
        } catch (err) { problem = failed(err); }
        const image = await page.screenshot({ type: 'jpeg', quality: 60 }).then((b) => Buffer.from(b).toString('base64'), () => null);
        return { ...(problem ?? { ok: true as const }), url: page.url(), image };
      });
    } catch (err) { return failed(err); }
  });

  app.get('/api/projects/:id/setup', async (req) => {
    const setup = await projectSetup(db, deps.config, z.string().uuid().parse((req.params as { id: string }).id));
    if (!setup) throw Object.assign(new Error('not found'), { statusCode: 404 });
    return setup;
  });

  app.post('/api/projects/:id/find-pages', async (req) => {
    const { id } = req.params as { id: string };
    const body = z.object({ environment: z.string().min(1), profile: z.string().min(1).optional() }).parse(req.body);
    const t = await target(id, body.environment, body.profile);
    try {
      return await visit(deps, { ...t.options, timeoutMs: 60_000 }, async (page) => {
        await t.signIn?.(page);
        return { ok: true as const, ...(await findPages(page, t.env.baseUrl)) };
      });
    } catch (err) { return failed(err); }
  });
}
