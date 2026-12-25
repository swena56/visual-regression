import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import puppeteer, { type Browser } from 'puppeteer';
import { chromiumArgs, launchBrowser } from '../capture/engine.js';
import type { Config } from '../config.js';
import { scriptEnvironment } from '../jobs/hostProcess.js';
import { OWNER_FILE, ownerEnv, ownerTag } from '../jobs/processTree.js';
import { bubblewrapArgs, bwrapPath, sandboxLevel } from '../jobs/sandbox.js';

/**
 * The browser of a recorder session. It opens other people's pages and obeys custom steps, so it gets none of the server's
 * secrets, and where possible a sandbox: without one, a step could open file:// addresses and read the server's files.
 */
export async function launchRecorderBrowser(config: Pick<Config, 'chromiumPath' | 'scriptSandbox'>, args: string[]): Promise<Browser> {
  if (sandboxLevel(config.scriptSandbox) === 'process') {
    // The mark is to find the browser by if the server is killed.
    return launchBrowser(config, { env: { ...scriptEnvironment(process.env, os.tmpdir()), ...ownerEnv() }, args });
  }
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'vr-step-'));
  const clean = () => rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined);
  try {
    await writeFile(path.join(tmp, OWNER_FILE), ownerTag());
    const chrome = config.chromiumPath ?? await puppeteer.executablePath();
    const browser = await puppeteer.launch({
      executablePath: bwrapPath(),
      ignoreDefaultArgs: true,
      args: [
        ...bubblewrapArgs({ tmp, chromiumPath: chrome }), '--', chrome,
        ...await puppeteer.defaultArgs({ headless: true, userDataDir: path.join(tmp, 'profile'), args: [...chromiumArgs({ noSandbox: process.env.CHROMIUM_NO_SANDBOX === 'true' }), ...args] }),
        '--remote-debugging-port=0',
      ],
      env: { ...scriptEnvironment(process.env, tmp), ...ownerEnv() } as Record<string, string>,
      protocolTimeout: 60_000,
    });
    browser.once('disconnected', () => { browser.process()?.kill('SIGKILL'); void clean(); });
    return browser;
  } catch (err) {
    await clean();
    throw err;
  }
}
