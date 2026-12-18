import { randomUUID } from 'node:crypto';
import type { Browser, Page } from 'puppeteer';
import { configurePage, type Viewport } from '../capture/engine.js';
import { ScenarioStepsSchema, StepSchema, type Step } from '../../shared/steps.js';
import { focusedSelector, inspect, type ElementInfo } from './selectors.js';
import { runStep } from './runner.js';
import { ValidationError } from '../services/references.js';
import type { AuthProfile } from '../routes/schemas.js';

export type RecorderMode = 'act' | 'mask' | 'inspect';

export interface SessionOptions {
  browser: Browser;
  page: Page;
  baseUrl: string;
  env: Record<string, string>;
  viewport: Viewport;
  authProfiles?: Record<string, AuthProfile>;
}

const FRAME_MS = 350;
const IDLE_MS = 10 * 60_000;

/**
 * One recording session: a headless browser the user drives through screenshots and input events.
 * All page operations are serialised through `run`, so clicks, typing and frame grabs never interleave.
 * Recorded actions are validated against the same schema the builder uses before they are kept.
 */
export class RecorderSession {
  readonly id = randomUUID();
  readonly origin: string;
  steps: Step[] = [];
  /** Next step to run in step-debugging mode. Stays on a failed step so it can be retried or skipped. */
  cursor = 0;
  mode: RecorderMode = 'act';
  lastActivity = Date.now();
  closed = false;
  private frame: Buffer | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private frameTimer?: NodeJS.Timeout;

  constructor(private readonly o: SessionOptions) {
    this.origin = new URL(o.baseUrl).origin;
    o.browser.on('disconnected', () => { this.closed = true; this.stopFrames(); });
    this.frameTimer = setInterval(() => {
      if (this.closed) return;
      void this.run(async () => {
        this.frame = Buffer.from(await this.o.page.screenshot({ type: 'jpeg', quality: 70 }));
      }).catch(() => undefined);
    }, FRAME_MS);
  }

  get viewport(): Viewport { return this.o.viewport; }
  get page(): Page { return this.o.page; }
  get baseUrl(): string { return this.o.baseUrl; }
  get env(): Record<string, string> { return this.o.env; }

  /** Runs one page operation at a time. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    this.lastActivity = Date.now();
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async latestFrame(waitMs = 3000): Promise<Buffer> {
    const end = Date.now() + waitMs;
    while (!this.frame && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    if (!this.frame) throw new ValidationError('no frame yet');
    return this.frame;
  }

  private stopFrames() {
    clearInterval(this.frameTimer);
    this.frameTimer = undefined;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopFrames();
    await this.o.browser.close().catch(() => this.o.browser.process()?.kill('SIGKILL'));
  }

  private push(step: Step) {
    this.steps.push(StepSchema.parse(step));
  }

  private settle(ms = 400) {
    return new Promise((r) => setTimeout(r, ms));
  }

  private currentUrl() {
    return this.page.url();
  }

  // ---------- Input handlers ----------

  async inspectAt(x: number, y: number): Promise<ElementInfo | null> {
    return this.run(() => inspect(this.page, x, y));
  }

  /** Click: in act mode the element is clicked and recorded; in mask mode it is only added to masks. */
  async click(x: number, y: number) {
    return this.run(async () => {
      const info = await inspect(this.page, x, y);
      if (!info) throw new ValidationError('no element at that point');
      if (this.mode === 'inspect') return { info, recorded: false };
      if (this.mode === 'mask') {
        const step: Step = { type: 'mask', selectors: [info.selector] };
        const last = this.steps[this.steps.length - 1];
        if (last?.type === 'mask') last.selectors = Array.from(new Set([...last.selectors, info.selector]));
        else this.push(step);
        return { step: this.steps[this.steps.length - 1], info, recorded: true };
      }
      const before = this.currentUrl();
      await this.page.mouse.click(x, y);
      await this.settle();
      const navigated = this.currentUrl() !== before;
      const step: Step = { type: 'click', selector: info.selector };
      this.push(step);
      if (navigated) this.push({ type: 'waitForReady', waitFor: [] });
      return { step, info, recorded: true, navigated };
    });
  }

  async hover(x: number, y: number) {
    return this.run(async () => { await this.page.mouse.move(x, y); });
  }

  async type(text: string) {
    return this.run(async () => {
      const selector = await focusedSelector(this.page);
      if (!selector) throw new ValidationError('click a text field first');
      const last = this.steps[this.steps.length - 1];
      if (last?.type === 'type' && last.selector === selector) last.text += text;
      else this.push({ type: 'type', selector, text });
      await this.page.keyboard.type(text);
    });
  }

  async key(key: string) {
    return this.run(async () => {
      await this.page.keyboard.press(key as never);
      this.push({ type: 'press', key });
    });
  }

  async scroll(deltaY: number) {
    return this.run(async () => {
      await this.page.mouse.wheel({ deltaY });
      await this.settle(150);
      const y = await this.page.evaluate(() => Math.round(window.scrollY));
      const last = this.steps[this.steps.length - 1];
      if (last?.type === 'scroll' && !last.selector) last.y = y;
      else this.push({ type: 'scroll', x: 0, y });
      return y;
    });
  }

  /** Address-bar navigation. Restricted to the environment's origin. */
  async navigate(target: string) {
    return this.run(async () => {
      const url = new URL(target.startsWith('/') ? `${this.baseUrl}${target}` : target);
      if (url.origin !== this.origin) throw new ValidationError(`navigation is limited to ${this.origin}`);
      await this.page.goto(url.href, { waitUntil: 'domcontentloaded' });
      const path = `${url.pathname}${url.search}${url.hash}`;
      this.push({ type: 'navigate', url: path });
      this.push({ type: 'waitForReady', waitFor: [] });
      return path;
    });
  }

  /** Loads a scenario's steps for step-by-step debugging. */
  loadSteps(steps: unknown[]) {
    this.steps = steps.map((s) => StepSchema.parse(s));
    this.cursor = 0;
  }

  /** Runs the next debug step against the live page. A failed step keeps the cursor in place. */
  async runNext(skip = false) {
    return this.run(async () => {
      if (this.cursor >= this.steps.length) return { index: this.cursor, ok: true, detail: 'no more steps', done: true };
      const index = this.cursor;
      if (skip) {
        this.cursor++;
        return { index, ok: true, detail: 'skipped', done: this.cursor >= this.steps.length };
      }
      try {
        const detail = await runStep(this.page, this.steps[index], { baseUrl: this.baseUrl, env: this.env, authProfiles: this.o.authProfiles });
        this.cursor++;
        return { index, ok: true, detail, done: this.cursor >= this.steps.length };
      } catch (err) {
        return { index, ok: false, detail: (err as Error).message, done: false };
      }
    });
  }

  /** Adds a step the user chose from inspection results (for example a click with a specific selector). */
  addStep(step: unknown) {
    this.steps.push(StepSchema.parse(step));
    return this.steps[this.steps.length - 1];
  }

  async checkpoint(key: string) {
    return this.run(async () => {
      const step: Step = StepSchema.parse({ type: 'capture', key, fullPage: false, mask: [] });
      this.steps.push(step);
      return step;
    });
  }

  /** Blocks cross-origin document navigations (for example a link to an external site). */
  async guardNavigation() {
    await this.page.setRequestInterception(true);
    this.page.on('request', (req) => {
      if (req.isNavigationRequest() && new URL(req.url()).origin !== this.origin) {
        void req.abort('blockedbyclient');
      } else {
        void req.continue();
      }
    });
  }

  // ---------- Step editing and testing ----------

  setSelector(index: number, selector: string) {
    const step = this.steps[index];
    if (!step) throw new ValidationError('no such step');
    if (step.type === 'click' || step.type === 'type') step.selector = selector;
    else if (step.type === 'mask') step.selectors = [selector];
    else throw new ValidationError('this step has no selector');
    StepSchema.parse(step);
  }

  remove(index: number) {
    if (!this.steps[index]) throw new ValidationError('no such step');
    this.steps.splice(index, 1);
  }

  async testStep(step: Step): Promise<string> {
    return this.run(() => runStep(this.page, step, { baseUrl: this.baseUrl, env: this.env, authProfiles: this.o.authProfiles }));
  }

  /** Full recorded journey as a builder spec (for insertion into the builder). */
  toSpec(name: string) {
    return ScenarioStepsSchema.parse({ name, tags: [], viewports: [this.viewport.name ?? 'desktop'], steps: this.steps });
  }

  async configure(timezone: string, locale: string) {
    await configurePage(this.page, { viewport: this.viewport, timezone, locale });
  }
}

/** Keeps a bounded number of sessions and closes idle ones. */
export class RecorderManager {
  private sessions = new Map<string, RecorderSession>();
  private sweeper: NodeJS.Timeout;

  constructor(private readonly maxSessions: number) {
    this.sweeper = setInterval(() => { void this.sweep(); }, 60_000);
    this.sweeper.unref();
  }

  count() { return this.sessions.size; }

  add(session: RecorderSession) {
    if (this.sessions.size >= this.maxSessions) {
      throw new ValidationError(`too many active recorder sessions (limit ${this.maxSessions}); close one first`);
    }
    this.sessions.set(session.id, session);
    return session;
  }

  get(id: string): RecorderSession {
    const s = this.sessions.get(id);
    if (!s || s.closed) {
      this.sessions.delete(id);
      throw Object.assign(new Error('recorder session not found or closed'), { statusCode: 404 });
    }
    return s;
  }

  async remove(id: string) {
    const s = this.sessions.get(id);
    this.sessions.delete(id);
    await s?.close();
  }

  async sweep() {
    for (const [id, s] of this.sessions) {
      if (s.closed || Date.now() - s.lastActivity > IDLE_MS) await this.remove(id);
    }
  }

  async closeAll() {
    clearInterval(this.sweeper);
    for (const id of Array.from(this.sessions.keys())) await this.remove(id);
  }
}
