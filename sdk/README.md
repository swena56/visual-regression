# Capture SDK

`defineScenario({ name, tags, viewports, run })` — see `index.d.ts` for the full context type.

- `capture(key, { mask, waitFor, fullPage, element, ignoreRegions, timeoutMs })` records a named checkpoint.
  Keys are stable identifiers: rename the scenario freely, but keep keys unless you intend new references.
- `actions.waitForReady({ waitFor })` waits for document, fonts and lazy images, then required selectors.
- `actions.mask(selectors)` paints masks manually (captures also accept `mask`).
- `env`, `baseUrl`, `viewport` describe the run.
