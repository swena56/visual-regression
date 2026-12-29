import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { ignoreCertificateErrors, networkPolicyArgs } from '../capture/engine.js';
import { launchRecorderBrowser } from '../recorder/browser.js';
import { allowedHosts } from '../services/executionPolicy.js';
import { RecorderManager, RecorderSession } from '../recorder/session.js';
import { adviceFor } from '../../shared/advice.js';
import { StepSchema } from '../../shared/steps.js';
import { fillRow } from '../../shared/table.js';
import { decryptSecret } from '../security/secrets.js';
import { withDefaults } from './schemas.js';
import { ValidationError } from '../services/references.js';
import { checkStartGroup } from '../services/startGroup.js';

const uuid = z.string().uuid();

const InputSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('click'), x: z.number().min(0), y: z.number().min(0) }),
  z.object({ type: z.literal('hover'), x: z.number().min(0), y: z.number().min(0) }),
  z.object({ type: z.literal('inspect'), x: z.number().min(0), y: z.number().min(0) }),
  z.object({ type: z.literal('text'), text: z.string().min(1).max(500) }),
  z.object({ type: z.literal('key'), key: z.string().min(1).max(40) }),
  z.object({ type: z.literal('scroll'), deltaY: z.number().min(-5000).max(5000) }),
  z.object({ type: z.literal('navigate'), url: z.string().min(1).max(2000) }),
  z.object({ type: z.literal('checkpoint'), key: z.string().min(1).max(80) }),
  z.object({ type: z.literal('mode'), mode: z.enum(['act', 'mask', 'inspect']) }),
]);

/** A page that does not open is a finding about the site, for the person to read. It is no error of this server. */
function siteProblem(err: unknown): unknown {
  const message = (err as Error)?.message?.split('\n')[0] ?? '';
  if (err instanceof ValidationError || !/net::ERR_|Navigation timeout/.test(message)) return err;
  const advice = adviceFor(message);
  return new ValidationError(`the page could not be opened: ${message}${advice ? `. ${advice.text}` : ''}`);
}

function present(s: RecorderSession) {
  return {
    id: s.id,
    url: s.page.url(),
    viewport: s.viewport,
    mode: s.mode,
    steps: s.steps,
    cursor: s.cursor,
    origin: s.origin,
  };
}

/**
 * Recorder API. Sessions are kept in memory: restarting the server ends them. Recorded steps are
 * returned to the client and become part of a scenario only when the user saves the builder.
 */
export function registerRecorderRoutes(app: FastifyInstance, deps: { db: Db; config: Config; recorder: RecorderManager }): void {
  const { db, config, recorder } = deps;

  app.post('/api/recorder/sessions', async (req, reply) => {
    const body = z.object({
      projectId: uuid,
      environment: z.string().min(1),
      viewport: z.string().min(1),
      startPath: z.string().max(2000).default('/'),
      /** Optional: load a scenario's steps for step-by-step debugging. */
      steps: z.array(z.unknown()).max(100).optional(),
      /** The step group the scenario starts with. It runs before the session is handed over. */
      startGroup: z.string().min(1).max(80).optional(),
      /** The values of one row, for a scenario with a table. The table may not be saved yet, so they come from the editor. */
      row: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/), z.string().max(2000)).optional(),
    }).parse(req.body);
    const proj = await db.query('SELECT settings FROM projects WHERE id = $1', [body.projectId]);
    if (!proj.rows[0]) throw Object.assign(new Error('not found'), { statusCode: 404 });
    const settings = withDefaults(proj.rows[0].settings);
    const env = settings.environments[body.environment];
    if (!env) throw new ValidationError(`environment "${body.environment}" is not configured`);
    const vp = settings.viewports[body.viewport];
    if (!vp) throw new ValidationError(`viewport "${body.viewport}" is not defined`);
    if (recorder.count() >= config.recorderMaxSessions) {
      throw new ValidationError('too many active recorder sessions; close one first');
    }

    if (body.startGroup) checkStartGroup(settings, body.startGroup);

    let secrets: Record<string, string>;
    try {
      secrets = Object.fromEntries(Object.entries(settings.secretEnv).map(([k, v]) => [k, decryptSecret(v)]));
    } catch {
      throw new ValidationError('the secret variables cannot be decrypted: check SECRET_KEY');
    }

    const hosts = allowedHosts(settings, env.baseUrl);
    const browser = await launchRecorderBrowser(config, hosts ? networkPolicyArgs(hosts) : []).catch((err: Error) => {
      throw err.message.startsWith('refusing') ? new ValidationError(err.message) : err;
    });
    try {
      if (env.ignoreCertificateErrors) await ignoreCertificateErrors(browser);
      const page = await browser.newPage();
      const session = new RecorderSession({
        browser,
        page,
        baseUrl: env.baseUrl,
        env: { ...settings.env, ...secrets, BASE_URL: env.baseUrl, ENVIRONMENT: body.environment, VIEWPORT: body.viewport },
        row: body.row,
        viewport: { name: body.viewport, ...vp },
        authProfiles: settings.authProfiles,
        stepGroups: settings.stepGroups,
        scriptTimeoutMs: settings.scriptTimeoutMs,
        scriptMemoryMb: config.scriptMemoryMb,
        scriptSandbox: config.scriptSandbox,
      });
      if (body.steps) session.loadSteps(body.steps);
      await session.configure(settings.timezone, settings.locale);
      await session.guardNavigation();
      // As in a run, loaded steps continue on the page the start script leaves open.
      const startPath = body.row ? fillRow(body.startPath, body.row) : body.startPath;
      if (body.steps) await session.open(startPath, false);
      if (body.startGroup) await session.runStart(body.startGroup);
      if (!body.steps) await session.open(startPath, true);
      recorder.add(session);
      reply.code(201);
      return present(session);
    } catch (err) {
      await browser.close().catch(() => browser.process()?.kill('SIGKILL'));
      throw siteProblem(err);
    }
  });

  app.get('/api/recorder/sessions/:id', async (req) => {
    const { id } = req.params as { id: string };
    return present(recorder.get(id));
  });

  app.get('/api/recorder/sessions/:id/frame', async (req, reply) => {
    const { id } = req.params as { id: string };
    const s = recorder.get(id);
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Page-Url', s.page.url());
    reply.type('image/jpeg');
    return s.latestFrame();
  });

  app.post('/api/recorder/sessions/:id/input', async (req) => {
    const { id } = req.params as { id: string };
    const s = recorder.get(id);
    const input = InputSchema.parse(req.body);
    switch (input.type) {
      case 'click': return s.click(input.x, input.y);
      case 'hover': await s.hover(input.x, input.y); return { ok: true };
      case 'inspect': return { info: await s.inspectAt(input.x, input.y) };
      case 'text': await s.type(input.text); return { ok: true, steps: s.steps };
      case 'key': await s.key(input.key); return { ok: true, steps: s.steps };
      case 'scroll': return { scrollY: await s.scroll(input.deltaY), steps: s.steps };
      case 'navigate': return { path: await s.navigate(input.url).catch((err) => { throw siteProblem(err); }), steps: s.steps, url: s.page.url() };
      case 'checkpoint': return { step: await s.checkpoint(input.key), steps: s.steps };
      case 'mode': s.mode = input.mode; return { mode: s.mode };
    }
  });

  // Run one recorded step (by index) or an arbitrary step, against the live page.
  app.post('/api/recorder/sessions/:id/test', async (req) => {
    const { id } = req.params as { id: string };
    const s = recorder.get(id);
    const body = z.object({ index: z.number().int().min(0).optional(), step: StepSchema.optional() }).parse(req.body);
    const step = body.step ?? s.steps[body.index ?? -1];
    if (!step) throw new ValidationError('no step to test');
    try {
      const detail = await s.testStep(step);
      return { ok: true, detail, url: s.page.url() };
    } catch (err) {
      return { ok: false, detail: (err as Error).message, url: s.page.url() };
    }
  });

  // Counts matches for a selector on the live page (the builder's selector check and picker).
  app.post('/api/recorder/sessions/:id/count', async (req) => {
    const { id } = req.params as { id: string };
    const s = recorder.get(id);
    const body = z.object({ selector: z.string().trim().min(1).max(500) }).parse(req.body);
    return { selector: body.selector, url: s.page.url(), ...(await s.countSelector(body.selector)) };
  });

  app.post('/api/recorder/sessions/:id/next', async (req) => {
    const { id } = req.params as { id: string };
    const s = recorder.get(id);
    const body = z.object({ skip: z.boolean().default(false) }).parse(req.body ?? {});
    const result = await s.runNext(body.skip);
    return { ...result, cursor: s.cursor, steps: s.steps };
  });

  // Runs the remaining debug steps and reports selectors that match nothing or more than one element.
  app.post('/api/recorder/sessions/:id/check-selectors', async (req) => {
    const { id } = req.params as { id: string };
    const s = recorder.get(id);
    const result = await s.checkSelectors();
    return { ...result, cursor: s.cursor, steps: s.steps };
  });

  app.post('/api/recorder/sessions/:id/steps', async (req) => {
    const { id } = req.params as { id: string };
    const s = recorder.get(id);
    const step = s.addStep(req.body);
    return { step, steps: s.steps };
  });

  app.patch('/api/recorder/sessions/:id/steps/:index', async (req) => {
    const { id, index } = req.params as { id: string; index: string };
    const s = recorder.get(id);
    const body = z.object({ selector: z.string().min(1).max(500) }).parse(req.body);
    s.setSelector(Number(index), body.selector);
    return { steps: s.steps };
  });

  app.delete('/api/recorder/sessions/:id/steps/:index', async (req) => {
    const { id, index } = req.params as { id: string; index: string };
    const s = recorder.get(id);
    s.remove(Number(index));
    return { steps: s.steps };
  });

  app.delete('/api/recorder/sessions/:id', async (req) => {
    const { id } = req.params as { id: string };
    await recorder.remove(id);
    return { ok: true };
  });
}

