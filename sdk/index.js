/**
 * @visual-regression capture SDK.
 *
 * Scenario scripts are ES modules that default-export a scenario created with defineScenario().
 * The runtime calls `run(context)` with:
 *   page      Puppeteer Page (fresh, isolated browser context per run item)
 *   capture   async (key, options?) => void  — named screenshot checkpoint
 *   actions   { waitForReady(options?), mask(selectors) }
 *   env       { BASE_URL, ENVIRONMENT, VIEWPORT, ...project environment variables }
 *   baseUrl   Base URL of the selected environment
 *   viewport  { name, width, height }
 *   log       (message) => void
 *
 * This file has no runtime dependencies so scripts can be shipped and versioned on their own.
 */

/** @param {import('./index').ScenarioDefinition} definition */
export function defineScenario(definition) {
  if (!definition || typeof definition !== 'object') throw new TypeError('defineScenario expects an object');
  if (typeof definition.name !== 'string' || !definition.name.trim()) {
    throw new TypeError('scenario.name must be a non-empty string');
  }
  if (typeof definition.run !== 'function') throw new TypeError('scenario.run must be a function');
  return {
    tags: [],
    viewports: ['desktop'],
    ...definition,
  };
}
