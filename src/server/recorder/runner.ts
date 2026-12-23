import type { Page } from 'puppeteer';
import type { Step } from '../../shared/steps.js';
import { waitForReady } from '../capture/engine.js';
import { signInWithProfile } from '../capture/login.js';
import { decryptSecret } from '../security/secrets.js';
import type { AuthProfile } from '../routes/schemas.js';

export interface NetworkMock { urlIncludes: string; status: number; contentType: string; body: string }

export interface StepContext {
  baseUrl: string;
  env: Record<string, string>;
  authProfiles?: Record<string, AuthProfile>;
  stepGroups?: Record<string, Step[]>;
  viewport?: { name: string; width: number; height: number };
  /** Registers a network mock with the live session's request interceptor. Without it, mock steps cannot run. */
  addMock?: (mock: NetworkMock) => void;
  /** Called before each step of a linked group runs (the selector check counts the step's selectors here). */
  beforeGroupStep?: (group: string, position: number, step: Step) => Promise<void>;
}

// Custom code runs as the body of an async function, exactly like the inside of a scenario's run().
const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;

/**
 * Executes a single visual step against a live page. Used by the recorder's "test this step" action and the
 * step debugger. Mirrors the compiled behaviour of the builder for the step types that act on the page.
 * `capture` and `mask` are acknowledged without producing images (images come from real runs).
 */
export async function runStep(page: Page, step: Step, ctx: StepContext): Promise<string> {
  const interpolate = (s: string) => s
    .replace(/\{\{baseUrl\}\}/g, ctx.baseUrl)
    .replace(/\{\{env\.([A-Za-z_][A-Za-z0-9_]*)\}\}/g, (_m, k: string) => ctx.env[k] ?? '');
  switch (step.type) {
    case 'navigate': {
      const url = step.url.startsWith('/') ? `${ctx.baseUrl}${step.url}` : interpolate(step.url);
      await page.goto(url, { waitUntil: 'domcontentloaded' });
      return `navigated to ${url}`;
    }
    case 'click': await page.locator(step.selector).click(); return 'clicked';
    case 'type': await page.locator(step.selector).fill(interpolate(step.text)); return 'text entered';
    case 'select': await page.select(step.selector, interpolate(step.value)); return 'option selected';
    case 'hover': await page.locator(step.selector).hover(); return 'hovered';
    case 'press': await page.keyboard.press(step.key as never); return `pressed ${step.key}`;
    case 'scroll':
      if (step.selector) await page.$eval(step.selector, (el) => el.scrollIntoView({ block: 'center' }));
      else await page.evaluate((x, y) => window.scrollTo(x, y), step.x, step.y);
      return 'scrolled';
    case 'waitForSelector':
      await page.waitForSelector(step.selector, { visible: true, timeout: step.timeoutMs });
      return 'element visible';
    case 'waitForState':
      await page.waitForFunction(step.expression, { timeout: step.timeoutMs });
      return 'state reached';
    case 'waitForReady':
      await waitForReady(page, { waitFor: step.waitFor });
      return 'page ready';
    case 'assertVisible':
      await page.waitForSelector(step.selector, { visible: true, timeout: 5000 });
      return 'visible';
    case 'assertText': {
      const text = await page.$eval(step.selector, (el) => el.textContent ?? '');
      if (!text.includes(step.text)) throw new Error(`expected "${step.selector}" to contain "${step.text}"`);
      return 'text matches';
    }
    case 'capture':
    case 'mask':
      return 'acknowledged (images are produced by runs)';
    case 'authenticate': {
      const profile = ctx.authProfiles?.[step.profile];
      if (!profile) throw new Error(`auth profile "${step.profile}" is not defined for this project`);
      let password: string;
      try { password = decryptSecret(profile.passwordCipher); } catch { throw new Error(`cannot decrypt credentials for profile "${step.profile}": check SECRET_KEY`); }
      await signInWithProfile(page, profile, password, ctx.baseUrl);
      return `signed in with profile "${step.profile}"`;
    }
    case 'mockResponse': {
      if (!ctx.addMock) throw new Error('network mocks need a live session with request interception');
      ctx.addMock({ urlIncludes: interpolate(step.urlIncludes), status: step.status, contentType: step.contentType, body: step.body });
      return `requests containing "${step.urlIncludes}" now answer ${step.status}`;
    }
    case 'customJs': {
      const logs: string[] = [];
      const captures: string[] = [];
      const actions = {
        waitForReady: (o?: { waitFor?: string[] }) => waitForReady(page, o),
        mask: async () => undefined,
        mockResponse: async (m: NetworkMock) => {
          if (!ctx.addMock) throw new Error('network mocks need a live session with request interception');
          ctx.addMock(m);
        },
        login: async (name: string) => { await runStep(page, { type: 'authenticate', profile: name } as Step, ctx); },
      };
      const capture = async (key: string) => { captures.push(key); };
      const env = { ...ctx.env, BASE_URL: ctx.baseUrl, VIEWPORT: ctx.viewport?.name ?? '' };
      let fn: (...a: unknown[]) => Promise<unknown>;
      try {
        fn = new AsyncFunction('page', 'capture', 'actions', 'baseUrl', 'env', 'viewport', 'log', step.code);
      } catch (err) {
        throw new Error(`custom code does not compile: ${(err as Error).message}`);
      }
      await fn(page, capture, actions, ctx.baseUrl, env, ctx.viewport ?? null, (m: unknown) => logs.push(String(m)));
      const parts = ['custom code ran'];
      if (captures.length) parts.push(`checkpoints acknowledged: ${captures.join(', ')}`);
      if (logs.length) parts.push(`log: ${logs.slice(-5).join(' | ')}`);
      return parts.join('; ');
    }
    case 'check': {
      const box = await page.waitForSelector(step.selector, { visible: true, timeout: 15000 });
      if (!box) throw new Error(`no element for ${step.selector}`);
      if ((await box.evaluate((el) => (el as HTMLInputElement).checked === true)) !== step.checked) await box.click();
      return step.checked ? 'checked' : 'unchecked';
    }
    case 'wait':
      await new Promise((r) => setTimeout(r, step.ms));
      return `waited ${step.ms} ms`;
    case 'setCookie':
      await page.setCookie({ name: step.name, value: interpolate(step.value), url: ctx.baseUrl });
      return `cookie "${step.name}" set`;
    case 'setStorage':
      await page.evaluate((kind, k, v) => (kind === 'session' ? window.sessionStorage : window.localStorage).setItem(k, v), step.storage, step.key, interpolate(step.value));
      return `${step.storage} storage "${step.key}" set`;
    case 'assertUrl': {
      const expected = interpolate(step.includes);
      await page.waitForFunction((x: string) => location.href.includes(x), { timeout: step.timeoutMs }, expected)
        .catch(() => { throw new Error(`${page.url()} does not contain ${expected}`); });
      return 'URL matches';
    }
    case 'useGroup': {
      // Runs the group's current steps in order; disabled ones are skipped, optional failures are noted.
      const group = ctx.stepGroups?.[step.group];
      if (!group) throw new Error(`no step group named "${step.group}"`);
      const notes: string[] = [];
      for (const [k, inner] of group.entries()) {
        if (inner.disabled) continue;
        try {
          await ctx.beforeGroupStep?.(step.group, k + 1, inner);
          await runStep(page, inner, ctx);
        } catch (err) {
          if ('optional' in inner && inner.optional) { notes.push(`optional step ${k + 1} skipped`); continue; }
          throw new Error(`group "${step.group}" step ${k + 1} (${inner.type}): ${(err as Error).message}`);
        }
      }
      return `ran ${group.length} step(s) of group "${step.group}"${notes.length ? ` (${notes.join(', ')})` : ''}`;
    }
    default:
      return 'unsupported';
  }
}
