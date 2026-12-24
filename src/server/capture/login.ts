import type { Page } from 'puppeteer';
import { waitForReady } from './engine.js';
import type { AuthProfile as StoredProfile } from '../routes/schemas.js';

type AuthProfile = Omit<StoredProfile, 'passwordCipher'>;

/**
 * Signs in through a stored profile. The caller supplies the decrypted password; this function never
 * logs it, and never includes typed values in errors.
 */
export async function signInWithProfile(page: Page, profile: AuthProfile, password: string, baseUrl: string): Promise<void> {
  if (profile.kind === 'cookies') return restoreSession(page, profile, password, baseUrl);
  const loginUrl = /^https?:\/\//.test(profile.loginUrl) ? profile.loginUrl : baseUrl + profile.loginUrl;
  await page.goto(loginUrl, { waitUntil: 'domcontentloaded' });
  await waitForReady(page, { waitFor: [profile.usernameSelector, profile.passwordSelector] });
  await page.locator(profile.usernameSelector).fill(profile.username);
  await page.locator(profile.passwordSelector).fill(password);
  await Promise.all([
    profile.submitSelector ? page.locator(profile.submitSelector).click() : page.keyboard.press('Enter'),
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => undefined),
  ]);
  if (profile.successSelector) {
    await page.waitForSelector(profile.successSelector, { visible: true, timeout: 15_000 });
  }
}

/**
 * Session profile: sets the cookies captured from a cURL command for the host it was sent to.
 * `secret` is the decrypted JSON cookie list. Cookie values are never logged or put in errors.
 */
async function restoreSession(page: Page, profile: AuthProfile, secret: string, baseUrl: string): Promise<void> {
  let cookies: { name: string; value: string }[];
  try {
    cookies = JSON.parse(secret);
    if (!Array.isArray(cookies)) throw new Error();
  } catch {
    throw new Error('stored session cookies are unreadable; paste the cURL command again');
  }
  const url = profile.cookieUrl || baseUrl;
  const secure = url.startsWith('https:');
  await page.setCookie(...cookies.map((c) => ({ name: c.name, value: c.value, url, secure, path: '/' })));
  if (profile.successSelector) {
    const target = /^https?:\/\//.test(profile.loginUrl) ? profile.loginUrl : baseUrl + profile.loginUrl;
    await page.goto(target, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector(profile.successSelector, { visible: true, timeout: 15_000 })
      .catch(() => { throw new Error(`session check failed: "${profile.successSelector}" did not appear; the cookies may have expired`); });
  }
}
