// Example scenario for the demo storefront. Copy-free: the seed script writes this file into SCRIPTS_DIR
// with __SDK__ replaced by the correct relative import path.
import { defineScenario } from '__SDK__';

export default defineScenario({
  name: 'Demo shop: browse and sign in',
  tags: ['smoke'],
  viewports: ['desktop', 'mobile'],

  async run({ page, capture, actions, baseUrl, log }) {
    await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded' });
    await actions.waitForReady({ waitFor: ['[data-testid="product-card"]'] });
    // The live clock is dynamic; the seeded product order is deterministic.
    await capture('product-list', { mask: ['[data-testid="timestamp"]'] });

    await capture('first-product-card', { element: '[data-testid="product-card"]' });

    await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
    await actions.waitForReady({ waitFor: ['[data-testid="login-form"]'] });
    await capture('login-form');

    // Wait for the navigation and the click together: a fast redirect can finish before a later listener attaches.
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
      page.click('[data-testid="login-submit"]'),
    ]);
    await actions.waitForReady({ waitFor: ['[data-testid="account-welcome"]'] });
    log(`signed in, now at ${page.url()}`);
    await capture('account-orders', { mask: ['.timestamp'] });
  },
});
