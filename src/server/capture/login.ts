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
 * Whether the page shows what only people without a sign-in see. Without a selector of its own a form profile goes by its two
 * fields together, because a user name field alone also appears on other pages.
 */
export async function signedOut(page: Page, profile: AuthProfile): Promise<boolean> {
  const signs = profile.signedOutSelector ? [profile.signedOutSelector] : profile.kind === 'form' ? [profile.usernameSelector, profile.passwordSelector] : [];
  if (!signs.length) return false;
  for (const selector of signs) {
    let visible = false;
    for (const el of await page.$$(selector)) { visible ||= await el.isVisible(); await el.dispose(); }
    if (!visible) return false;
  }
  return true;
}

/**
 * The profile for a run on another address than its environment's. What it says about the environment's own site then holds
 * for the other address; what it says about other hosts, such as an identity provider, stays.
 */
export function profileAt<P extends AuthProfile>(profile: P, from: string, to: string): P {
  const move = (url: string) => {
    if (!URL.canParse(url) || new URL(url).origin !== new URL(from).origin) return url;
    const u = new URL(url);
    return `${new URL(to).origin}${u.pathname}${u.search}${u.hash}`;
  };
  return { ...profile, loginUrl: move(profile.loginUrl), ...(profile.cookieUrl ? { cookieUrl: move(profile.cookieUrl) } : {}) };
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
