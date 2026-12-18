import type { Page } from 'puppeteer';
import type { Step } from '../../shared/steps.js';
import { waitForReady } from '../capture/engine.js';

/**
 * Executes a single visual step against a live page. Used by the recorder's "test this step" action.
 * Mirrors the compiled behaviour of the builder for the step types that act on the page.
 * `capture` and `mask` are acknowledged without producing images (images come from real runs).
 */
export async function runStep(page: Page, step: Step, ctx: { baseUrl: string; env: Record<string, string> }): Promise<string> {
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
    case 'authenticate':
    case 'mockResponse':
    case 'customJs':
      return 'skipped in the recorder (run it from a scenario)';
    default:
      return 'unsupported';
  }
}
