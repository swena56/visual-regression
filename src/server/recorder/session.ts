import { randomUUID } from 'node:crypto';
import type { Browser, Page } from 'puppeteer';
import type { SandboxMode } from '../jobs/sandbox.js';
import { configurePage, type Viewport } from '../capture/engine.js';
import { ScenarioStepsSchema, selectorTargets, StepSchema, type Step } from '../../shared/steps.js';
import { focusedSelector, inspect, type ElementInfo } from './selectors.js';
import { runStep, withRow, type NetworkMock, type StepContext } from './runner.js';
import { ValidationError } from '../services/references.js';
import type { AuthProfile } from '../routes/schemas.js';
import { openUrl, stepUrl } from '../../shared/urls.js';
import { fillRow } from '../../shared/table.js';

export type RecorderMode = 'act' | 'mask' | 'inspect';

export interface SelectorCheck {
  index: number; type: string; field: string; selector: string; expect: 'one' | 'some';
  count: number; visible: number; problem: string | null;
  /** Set for a step inside a linked group: the group's name and the step's position in it (from 1). */
  group?: { name: string; position: number };
}

export interface SessionOptions {
  browser: Browser;
  page: Page;
  baseUrl: string;
  env: Record<string, string>;
  /** The row of the scenario's table that the steps use. */
  row?: Record<string, string>;
  viewport: Viewport;
  authProfiles?: Record<string, AuthProfile>;
  stepGroups?: Record<string, Step[]>;
  scriptTimeoutMs?: number;
  scriptMemoryMb?: number;
  scriptSandbox?: SandboxMode;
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

  /**
   * Opens the first page. A recording starts with this step: without it, a run would act on an empty browser tab.
   * Debugging passes `record: false`, because the loaded steps already say what to open.
   */
  async open(target: string, record: boolean) {
    if (record) return this.navigate(target);
    return this.run(() => this.page.goto(openUrl(this.baseUrl, target).href, { waitUntil: 'domcontentloaded' }));
  }

  /** Runs the step group the scenario starts with. It is not part of the recorded or loaded steps. */
  async runStart(group: string) {
    await this.testStep({ type: 'useGroup', group }).catch((err: Error) => { throw new ValidationError(`the start script failed: ${err.message}`); });
  }

  /** Address-bar navigation. Restricted to the environment's origin. */
  async navigate(target: string) {
    return this.run(async () => {
      const url = openUrl(this.baseUrl, target);
      if (url.origin !== this.origin) throw new ValidationError(`navigation is limited to ${this.origin}`);
      await this.page.goto(url.href, { waitUntil: 'domcontentloaded' });
      const path = stepUrl(this.baseUrl, url);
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
      if (skip || this.steps[index].disabled) {
        this.cursor++;
        return { index, ok: true, detail: skip ? 'skipped' : 'disabled, skipped', done: this.cursor >= this.steps.length };
      }
      try {
        const detail = await runStep(this.page, this.steps[index], this.stepContext());
        this.cursor++;
        return { index, ok: true, detail, done: this.cursor >= this.steps.length };
      } catch (err) {
        const step = this.steps[index];
        if ('optional' in step && step.optional) {
          // Same as a real run: an optional step's failure is reported and the scenario moves on.
          this.cursor++;
          return { index, ok: true, detail: `optional step failed and was skipped: ${(err as Error).message}`, done: this.cursor >= this.steps.length };
        }
        return { index, ok: false, detail: (err as Error).message, done: false };
      }
    });
  }

  /**
   * Re-checks selectors: runs the loaded steps from the cursor to the end, and before each one counts what its
   * selectors match on the live page (after waiting briefly for them to appear). Stops at a step that fails.
   * Reports, per selector, whether it matches nothing or (for single-element steps) more than one element.
   */
  async checkSelectors(waitMs = 3000): Promise<{ results: SelectorCheck[]; stoppedAt: { index: number; detail: string } | null }> {
    const results: SelectorCheck[] = [];
    // Called inside the page queue (from runNext), so it must not queue page work itself.
    const check = async (index: number, step: Step, group?: SelectorCheck['group']) => {
      for (const t of selectorTargets(withRow(step, this.o.row))) {
        await this.page.waitForSelector(t.selector, { timeout: waitMs }).catch(() => undefined);
        const c = await this.countSelectorNow(t.selector);
        const problem = 'error' in c ? c.error
          : c.count === 0 ? 'matches nothing on the page'
          : t.expect === 'one' && c.count > 1 ? `matches ${c.count} elements; the first one is used` : null;
        results.push({ index, type: step.type, field: t.field, selector: t.selector, expect: t.expect,
          count: 'error' in c ? 0 : c.count, visible: 'error' in c ? 0 : c.visible, problem, ...(group ? { group } : {}) });
      }
    };
    try {
      while (this.cursor < this.steps.length) {
        const index = this.cursor;
        const step = this.steps[index];
        if (!step.disabled) await this.run(() => check(index, step));
        this.groupHook = (name, position, inner) => check(index, inner, { name, position });
        const r = await this.runNext(false);
        this.groupHook = undefined;
        if (!r.ok) return { results, stoppedAt: { index: r.index, detail: r.detail } };
        if (r.done) break;
      }
    } finally {
      this.groupHook = undefined;
    }
    return { results, stoppedAt: null };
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
      const mock = this.mocks.find((m) => req.url().includes(m.urlIncludes));
      if (req.isNavigationRequest() && new URL(req.url()).origin !== this.origin) {
        void req.abort('blockedbyclient');
      } else if (mock) {
        void req.respond({ status: mock.status, contentType: mock.contentType, body: mock.body }).catch(() => undefined);
      } else {
        void req.continue();
      }
    });
  }

  // ---------- Step editing and testing ----------

  setSelector(index: number, selector: string) {
    const step = this.steps[index];
    if (!step) throw new ValidationError('no such step');
    if ('selector' in step) step.selector = selector;
    else if (step.type === 'mask') step.selectors = [selector];
    else throw new ValidationError('this step has no selector');
    StepSchema.parse(step);
  }

  remove(index: number) {
    if (!this.steps[index]) throw new ValidationError('no such step');
    this.steps.splice(index, 1);
  }

  /** How many elements a selector matches on the live page right now, and how many of those have a size. */
  async countSelector(selector: string): Promise<{ count: number; visible: number } | { error: string }> {
    return this.run(() => this.countSelectorNow(fillRow(selector, this.o.row ?? {})));
  }

  private countSelectorNow(selector: string): Promise<{ count: number; visible: number } | { error: string }> {
    // Plain JavaScript string, for the same reason as the inspector source in selectors.ts.
    const source = `(function (s) {
      var els;
      try { els = document.querySelectorAll(s); } catch (e) { return { error: 'not a valid CSS selector' }; }
      var visible = 0;
      for (var i = 0; i < els.length; i++) { var r = els[i].getBoundingClientRect(); if (r.width > 0 && r.height > 0) visible++; }
      return { count: els.length, visible: visible };
    })(${JSON.stringify(selector)})`;
    return this.page.evaluate(source) as Promise<{ count: number; visible: number } | { error: string }>;
  }

  async testStep(step: Step): Promise<string> {
    return this.run(() => runStep(this.page, step, this.stepContext()));
  }

  /** Mocks registered by mockResponse steps (or custom code) in this session, matched in order. */
  readonly mocks: NetworkMock[] = [];

  private stepContext(): StepContext {
    const v = this.o.viewport;
    return {
      baseUrl: this.baseUrl, env: this.env, row: this.o.row, authProfiles: this.o.authProfiles, stepGroups: this.o.stepGroups,
      scriptTimeoutMs: this.o.scriptTimeoutMs, scriptMemoryMb: this.o.scriptMemoryMb, scriptSandbox: this.o.scriptSandbox,
      viewport: { name: v.name, width: v.width, height: v.height },
      addMock: (m) => { this.mocks.push(m); },
      beforeGroupStep: (group, position, step) => this.groupHook?.(group, position, step) ?? Promise.resolve(),
    };
  }

  /** Set only while the selector check runs a step, to count selectors inside linked groups. */
  private groupHook: StepContext['beforeGroupStep'];

  /** Full recorded journey as a builder spec (for insertion into the builder). */
  toSpec(name: string) {
    return ScenarioStepsSchema.parse({ name, tags: [], viewports: [this.viewport.name ?? 'desktop'], steps: this.steps });
  }

  async configure(timezone: string, locale: string) {
    // One pixel per pixel of the page: clicks on the picture and its size over the network depend on it, selectors do not.
    await configurePage(this.page, { viewport: { ...this.viewport, pixelRatio: 1 }, timezone, locale: this.viewport.locale ?? locale });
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

  /** Browsers opened for a short look, which count like sessions. */
  private visits = 0;

  count() { return this.sessions.size + this.visits; }

  /** Takes a place for a short look at a site. The caller gives it back with the function returned. */
  reserve(): () => void {
    if (this.count() >= this.maxSessions) throw new ValidationError(`all ${this.maxSessions} browser(s) for recording and checking are in use; close a recorder and try again`);
    this.visits++;
    return () => { this.visits--; };
  }

  add(session: RecorderSession) {
    if (this.count() >= this.maxSessions) {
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
