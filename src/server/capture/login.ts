import type { Page } from 'puppeteer';
import { waitForReady } from './engine.js';
import type { AuthProfile } from '../routes/schemas.js';

/**
 * Signs in through a stored profile. The caller supplies the decrypted password; this function never
 * logs it, and never includes typed values in errors.
 */
export async function signInWithProfile(page: Page, profile: AuthProfile, password: string, baseUrl: string): Promise<void> {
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
