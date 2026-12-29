import type { Page } from 'puppeteer';
import { ignoreCertificateErrors, networkPolicyArgs } from '../capture/engine.js';
import type { Config } from '../config.js';
import { ValidationError } from '../services/references.js';
import { launchRecorderBrowser } from './browser.js';
import type { RecorderManager } from './session.js';

/**
 * Opens a browser for one short look at a site and closes it again, whatever happens. It takes the place of a recorder
 * session while it lasts, so the server never runs more browsers for people than it was set up for.
 */
export async function visit<T>(
  { config, recorder }: { config: Config; recorder: RecorderManager },
  o: { anyCertificate?: boolean; hosts?: string[] | null; timeoutMs: number },
  look: (page: Page) => Promise<T>,
): Promise<T> {
  const release = recorder.reserve();
  let timer: NodeJS.Timeout | undefined;
  try {
    const browser = await launchRecorderBrowser(config, o.hosts ? networkPolicyArgs(o.hosts) : []).catch((err: Error) => {
      throw err.message.startsWith('refusing') ? new ValidationError(err.message) : err;
    });
    try {
      if (o.anyCertificate) await ignoreCertificateErrors(browser);
      const work = look(await browser.newPage());
      work.catch(() => undefined);
      return await Promise.race([work, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Navigation timeout of ${o.timeoutMs} ms exceeded`)), o.timeoutMs);
      })]);
    } finally {
      clearTimeout(timer);
      await browser.close().catch(() => browser.process()?.kill('SIGKILL'));
    }
  } finally {
    release();
  }
}
