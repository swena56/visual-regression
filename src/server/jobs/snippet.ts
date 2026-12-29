import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Page } from 'puppeteer';
import { startHost } from './hostProcess.js';
import type { SandboxMode } from './sandbox.js';

export interface SnippetJob {
  code: string;
  /** Address of the session's browser, and which of its pages to use. */
  browser: string;
  targetId: string;
  baseUrl: string;
  env: Record<string, string>;
  viewport: { name: string; width: number; height: number } | null;
  /** The row of the scenario's table that is used, if the code uses one. */
  row: Record<string, string> | null;
}
export type SnippetToHost = { type: 'start'; job: SnippetJob } | { type: 'reply'; id: number; error?: string };
type FromSnippet =
  /** The code is about to run; its time limit starts now. */
  | { type: 'running' }
  | { type: 'request'; id: number; method: 'mock' | 'login'; args: unknown }
  | { type: 'done'; error?: string; logs: string[]; captures: string[] };

const START_MS = 60_000;

/**
 * Runs custom code against the open page of a recorder session, in a process of its own. `mock` and `login` act on the
 * session itself, so they are carried out here. Listeners and timers the code sets up end with the step.
 */
export async function runSnippet(
  page: Page, input: Pick<SnippetJob, 'code' | 'baseUrl' | 'env' | 'viewport' | 'row'>,
  opts: { timeoutMs: number; memoryMb: number; sandbox?: SandboxMode; mock: (m: any) => void; login: (name: string) => Promise<void> },
): Promise<{ logs: string[]; captures: string[] }> {
  const cdp = await page.createCDPSession();
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  await cdp.detach();
  const job: SnippetJob = { ...input, browser: page.browser().wsEndpoint(), targetId: targetInfo.targetId };
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'vr-step-'));
  const { child } = startHost('snippetHost', { tmp, memoryMb: opts.memoryMb, sandbox: opts.sandbox });
  const exited = new Promise<void>((r) => { child.once('exit', () => r()); child.once('error', () => r()); });
  child.stdout?.resume();
  let stderr = '';
  child.stderr?.on('data', (b: Buffer) => { stderr = (stderr + b.toString()).slice(-4000); });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await new Promise((resolve, reject) => {
      const reply = (m: SnippetToHost) => { if (child.connected) child.send(m, () => undefined); };
      const limit = (ms: number, message: string) => { clearTimeout(timer); timer = setTimeout(() => reject(new Error(message)), ms); };
      limit(START_MS, `the process for the custom code did not start within ${START_MS / 1000} s`);
      child.on('message', (m: FromSnippet) => {
        if (m.type === 'running') { limit(opts.timeoutMs, `custom code did not finish within ${opts.timeoutMs / 1000} s and was stopped`); return; }
        if (m.type === 'done') { if (m.error === undefined) resolve({ logs: m.logs, captures: m.captures }); else reject(new Error(m.error)); return; }
        void (async () => { if (m.method === 'mock') opts.mock(m.args); else await opts.login(String(m.args)); })()
          .then(() => reply({ type: 'reply', id: m.id }), (err: Error) => reply({ type: 'reply', id: m.id, error: err.message }));
      });
      child.once('error', (err) => reject(new Error(`could not start a process for the custom code: ${err.message}`)));
      child.once('exit', (code, sig) => reject(new Error(/heap out of memory/i.test(stderr)
        ? `the custom code used more than ${opts.memoryMb} MB of memory (SCRIPT_MEMORY_MB)` : `the custom code ended its own process (${sig ?? `exit code ${code}`})`)));
      reply({ type: 'start', job });
    });
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
    await exited;
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}
