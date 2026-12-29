// Entry point of the process that runs ONE piece of custom code for the recorder or step debugger, on the page of an
// already open session. Started by snippet.ts. An endless loop or a crash here ends the step, not the server.
import puppeteer, { type Page } from 'puppeteer';
import { waitForReady } from '../capture/engine.js';
import { strictRow } from '../../shared/table.js';
import type { SnippetJob, SnippetToHost } from './snippet.js';

// Custom code runs as the body of an async function, exactly like the inside of a scenario's run().
const AsyncFunction = Object.getPrototypeOf(async () => undefined).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;

let finished = false;
const logs: string[] = [];
const captures: string[] = [];
const waiting = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
let nextId = 1;
const call = (method: 'mock' | 'login', args: unknown) => new Promise<void>((resolve, reject) => {
  const id = nextId++;
  waiting.set(id, { resolve, reject });
  process.send?.({ type: 'request', id, method, args });
});

function finish(error?: unknown): void {
  if (finished) return;
  finished = true;
  const message = error === undefined ? undefined : error instanceof Error ? error.message : String(error);
  process.send?.({ type: 'done', error: message, logs: logs.slice(-5), captures }, undefined, undefined, () => process.exit(0));
}
process.on('uncaughtException', finish);
process.on('unhandledRejection', finish);
process.on('disconnect', () => process.exit(1));
process.on('message', (m: SnippetToHost) => {
  if (m.type === 'start') { run(m.job).then(() => finish(), finish); return; }
  const w = waiting.get(m.id);
  waiting.delete(m.id);
  if (m.error === undefined) w?.resolve(); else w?.reject(new Error(m.error));
});

async function run(job: SnippetJob): Promise<void> {
  let fn: (...a: unknown[]) => Promise<unknown>;
  try {
    // Named only when the code uses it, as in a run: it may use the name for something else.
    fn = new AsyncFunction('page', 'capture', 'actions', 'baseUrl', 'env', 'viewport', 'log', ...(job.row ? ['row'] : []), job.code);
  } catch (err) {
    throw new Error(`custom code does not compile: ${(err as Error).message}`);
  }
  // Without defaultViewport: null, connecting would resize the page.
  const browser = await puppeteer.connect({ browserWSEndpoint: job.browser, defaultViewport: null });
  const page = await findPage(await browser.pages(), job.targetId);
  process.send?.({ type: 'running' });
  await fn(
    page,
    async (key: string) => { captures.push(String(key)); },
    {
      waitForReady: (o?: { waitFor?: string[] }) => waitForReady(page, o),
      mask: async () => undefined,
      mockResponse: (m: unknown) => call('mock', m),
      login: (name: string) => call('login', name),
    },
    job.baseUrl, job.env, job.viewport, (m: unknown) => logs.push(String(m).slice(0, 4000)),
    ...(job.row ? [strictRow(job.row)] : []),
  );
}

async function findPage(pages: Page[], targetId: string): Promise<Page> {
  for (const page of pages) {
    const cdp = await page.createCDPSession();
    const { targetInfo } = await cdp.send('Target.getTargetInfo');
    await cdp.detach();
    if (targetInfo.targetId === targetId) return page;
  }
  throw new Error('the page of this session is no longer open');
}
