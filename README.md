# Visual Regression

A self-hosted visual regression workstation: author Puppeteer capture scripts, run them in isolated headless Chromium, review pixel differences side by side, and promote selected captures to reference images with a full, append-only history.

## Status

This covers **Phases 1, 2 and 3** of the product brief.

Remaining work is in [docs/ROADMAP.md](docs/ROADMAP.md). Limits and the reasons for current choices are in [docs/KNOWN-LIMITS.md](docs/KNOWN-LIMITS.md). Everything listed under "Built" is covered by automated tests (unit, PostgreSQL-backed, and end-to-end against real Chrome).

**Built**
- Projects with environments, viewports, comparison and stability settings (validated JSON).
- Scenarios backed by script files in `SCRIPTS_DIR`, with stable identifiers (UUIDs for scenarios and checkpoints, never names or paths).
- Capture SDK (`sdk/`): `defineScenario`, named checkpoints, masks, element and full-page captures, `ignoreRegions`.
- Deterministic capture pipeline: pinned Chromium flags and device scale factor, timezone and locale, seeded `Math.random`, optional frozen `Date`, reduced motion, animation and transition freezing, lazy-image loading, font and image readiness, masks, and consecutive-frame stability checks with bounded retries.
- Unstable captures are classified `unstable` with the reason and the regions that kept changing. Thresholds are never relaxed automatically.
- Pixel comparison (Pixelmatch on Sharp-decoded RGBA): changed pixel count and percentage, per-pixel tolerance, anti-aliasing option, ignored regions with raw and masked statistics, dimension mismatch detection with no resizing, connected changed-region bounding boxes, and the exact comparison configuration stored on each capture.
- Content-addressed artifact store (SHA-256), atomic writes (temp file, fsync, verify, rename), deduplication, and read-time integrity checks.
- Run queue on PostgreSQL (`FOR UPDATE SKIP LOCKED`), priorities, configurable concurrency, one browser process and browser context per run item, heartbeats, orphan recovery, cancellation that SIGKILLs the browser process, script timeouts, and retries only when an attempt produced no captures.
- Failure classes kept distinct: `passed`, `visual_change`, `missing_reference`, `unstable`, `script_failure`, `infra_failure`, and run-level `cancelled`.
- Diagnostics per run item: console errors, page errors, failed requests, browser version, and step timings.
- Review workspace: filterable capture list, side-by-side, three-panel (reference, current, diff), overlay with opacity, draggable slider, blink, fit and 100% zoom, synchronized scrolling, changed-region navigation, and keyboard shortcuts.
- Transactional reference promotion: selective, bulk, and filter-based selection; eligibility preview; stale-review detection; all-or-nothing writes; per-head row locks; a confirmation summary showing current and proposed revisions.
- Immutable reference revision history (a database trigger rejects `UPDATE` and `DELETE`), rollback that appends a new revision, and an audit log of sensitive operations.
- Monaco code editor with JavaScript and TypeScript checking, Puppeteer and SDK autocomplete (declarations served by the API), `env.` completion from project variables, format, and find and replace (built in).
- Visual scenario builder: 19 step types (navigate, click, enter text, select, hover, key press, scroll, waits, sign-in, network mock, mask, assertions, capture, custom JavaScript), drag-and-drop ordering, duplicate, live generated code. Steps compile to a normal ES module; the file records its own step model and a body hash.
- Custom code is detected, not discarded: a script edited by hand becomes read-only in the builder, with a clear notice and an explicit "start over" action.
- Reusable sign-in profiles. Passwords are encrypted with AES-256-GCM (key from `SECRET_KEY`), returned only as a flag, and resolved on the server at run time, so they never appear in scripts or API responses.
- Script revision history: every save is kept (append-only, enforced by trigger). View and restore; restoring appends a revision.
- Network mocking (`mockResponse`) and run-wide masks (`mask`) usable from scripts and the builder.
- Interactive recorder: "Record on live page" opens a headless browser for the chosen environment and viewport, streams a live view, and records clicks, typing, key presses, scrolling, navigation and checkpoints as builder steps. Mask mode marks elements without clicking them; inspect mode lists the selector candidates for an element, each with its match count, so you can pick a unique one. Each recorded step can be tested on the live page, have its selector edited, or be removed. Steps join the scenario only when you choose "Add to scenario".
- Recorder limits: sessions live in server memory (a restart ends them), at most `RECORDER_MAX_SESSIONS` run at once (default 2), idle sessions close after 10 minutes, and navigation is limited to the environment's origin.
- React + Vite + Tailwind client served by the API process; light and dark themes persisted in localStorage.

**Not built yet** (called out so nothing looks like a silent gap)
- Reusable step templates, step-by-step debugging, and live screenshot preview while authoring (Phase 2).
- AI assistance (Phase 5).
- Authentication, project-level access control, and reviewer/admin roles. The API currently trusts the `X-Reviewer` header, so deploy it on a private network or behind an authenticating proxy.
- Redis and BullMQ. The queue lives in PostgreSQL for now, which removes an infrastructure dependency. This is a deliberate deviation from the brief; revisit it when workers run on separate machines.
- Server-Sent Events. The UI polls every 1.5 to 2 seconds.
- Process-level sandboxing for scripts. Scripts run as code inside the worker runtime with their own browser process; they are not isolated from the filesystem or network.
- Schedules, CI/CD integration, notifications, dashboard analytics, storage retention and cleanup previews, backup and restore tooling, project export and import, S3-compatible storage, command palette, and live script previews.

## Quick start (Docker)

```bash
cp .env.example .env          # set POSTGRES_PASSWORD and SECRET_KEY
docker compose up -d --build
open http://127.0.0.1:8080
```

Create your first project in the UI (Projects, then New project) and add an environment whose `baseUrl` is reachable from inside the container.

The Compose file binds the app to `127.0.0.1` on the host. Named volumes `pgdata` and `appdata` hold all state; rebuilding the image does not touch them.

> This environment could not reach a Docker daemon, so the image has not been built or run here. The Dockerfile and Compose file are written but unverified.

## Local development

Requirements: Node.js 20+ and PostgreSQL 13+ (or Docker for the database only).

```bash
npm install                 # downloads Chrome for Testing via Puppeteer
docker compose up -d postgres
export DATABASE_URL=postgres://vr:change-me@127.0.0.1:5432/visual_regression
npm run migrate
npm run dev                 # API on :8080, Vite on :5173 (proxies /api)
npm run demo:site           # demo storefront on :4040
node examples/seed-demo.mjs # creates the "Demo Shop" project and its scenario
```

Open http://127.0.0.1:5173, go to **Projects → Demo Shop → Run all scenarios**, then review in **Review Queue**.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | `postgres://vr:vr@localhost:5432/visual_regression` | PostgreSQL connection |
| `DATA_DIR` | `./data` | Artifacts (`objects/`) and temp files (`tmp/`) |
| `SCRIPTS_DIR` | `$DATA_DIR/scripts` | Scenario script files |
| `HOST` / `PORT` | `127.0.0.1` / `8080` | Listen address |
| `WORKER_CONCURRENCY` | `1` | Browser runs in parallel |
| `WORKER_ENABLED` | `true` | Set `false` on an API-only process |
| `CHROMIUM_PATH` | Puppeteer's Chrome | Use a specific browser binary |
| `CHROMIUM_NO_SANDBOX` | unset | Set `true` in containers without user namespaces |
| `BROWSER_KEY` | `chromium-pinned` | Identifies the browser build for reference heads. Pin it per deployment |
| `SECRET_KEY` | unset | Encrypts sign-in profile passwords (AES-256-GCM). Required to save a profile; 16+ characters. Losing it makes stored passwords unrecoverable |
| `RECORDER_MAX_SESSIONS` | `2` | Concurrent interactive recorder browsers |
| `ORPHAN_TIMEOUT_MS` | `60000` | Heartbeat age after which a claimed item is recovered |
| `DEFAULT_TIMEZONE` / `DEFAULT_LOCALE` | `UTC` / `en-US` | Defaults for new projects |

Project settings (validated on save):

```jsonc
{
  "environments": { "staging": { "baseUrl": "https://staging.example.com" } },
  "viewports": { "desktop": { "width": 1440, "height": 900 }, "mobile": { "width": 390, "height": 844 } },
  "comparison": { "colorThreshold": 0.1, "includeAntialiasing": false, "maxMismatchPct": 0 },
  "stability": { "frames": 3, "settleMs": 150, "maxAttempts": 3, "maxFramePairDiffPct": 0, "colorThreshold": 0.1 },
  "timezone": "UTC", "locale": "en-US",
  "frozenTime": "2026-01-01T00:00:00.000Z", "randomSeed": 42,
  "scriptTimeoutMs": 120000,
  "env": { "FEATURE_FLAG": "on" }
}
```

`maxMismatchPct` defaults to `0`, so any changed pixel is a visual change. Raise it only deliberately, per project, and record why.

## Writing scenarios

A scenario is an ES module in `SCRIPTS_DIR` that default-exports `defineScenario`:

```js
import { defineScenario } from '../../sdk/index.js';

export default defineScenario({
  name: 'Checkout',
  tags: ['smoke'],
  viewports: ['desktop', 'mobile'],
  async run({ page, capture, actions, baseUrl, env }) {
    await page.goto(`${baseUrl}/products`, { waitUntil: 'domcontentloaded' });
    await actions.waitForReady({ waitFor: ['[data-testid="product-card"]'] });
    await capture('product-list', { mask: ['.timestamp'] });
    await page.click('[data-testid="product-card"]');
    await capture('product-details', { element: '[data-testid="details"]' });
  },
});
```

- Checkpoint keys are identifiers. Renaming a key creates a new capture definition and new references; renaming a scenario changes nothing.
- `waitForReady` is the readiness step: document load, fonts, lazy images (scrolled through once), and the listed selectors. A failure there is a `script_failure`, not a visual result.
- Each `capture` runs stability checks before comparing: consecutive frames must match under the project's stability policy, up to `maxAttempts`.
- Make the application's data deterministic. The harness provides a seeded `Math.random` and optionally a frozen clock; it does not fabricate server data.

## Reviewing and promoting

1. Filter the Review Queue by status, review state, viewport, or minimum diff percentage.
2. Use `j` and `k` to move, `1` to `5` to switch comparison modes, `n` for the next changed region, and `f` for full screen.
3. Approve (`a`) or reject with a comment (`r`). Reviews are recorded on the capture.
4. Select captures (`x` or the checkboxes) and press `p`. The dialog previews each change: current revision, proposed image, and eligibility. Ineligible captures (failed, unstable, already promoted, or stale) are listed and excluded.
5. Confirm. Promotion runs in one transaction. If any reference moved since the comparison, nothing is written and the dialog shows exactly which captures conflict.

Reference history is in **Reference Library**. Restoring an earlier revision appends a new revision that points at the old image.

## HTTP API

All routes are under `/api`. Once access control is on (see below), send `Authorization: Bearer <token>`. Before the first token exists, the server runs in open local mode and attributes writes from `X-Reviewer`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Liveness and database check |
| GET / POST | `/projects` | List or create projects |
| GET | `/projects/:id` | Project with scenarios |
| PUT | `/projects/:id/settings` | Replace settings (validated) |
| GET | `/scripts` | Script files under `SCRIPTS_DIR` |
| POST | `/projects/:id/scenarios` | Register a scenario (`createTemplate: true` writes a starter script) |
| PATCH | `/scenarios/:id` | Rename, retag, or change viewports |
| GET / PUT | `/scenarios/:id/script` | Read or atomically replace the script file |
| POST | `/projects/:id/runs` | Start a run: `{ environment, scenarioIds?, tags?, viewports?, priority? }` |
| GET | `/runs?projectId=` | Recent runs |
| GET | `/runs/:id` | Run with items, diagnostics, and capture counts by status |
| POST | `/runs/:id/cancel` | Cancel queued items and terminate running browsers |
| GET | `/captures` | Filtered captures (`projectId`, `runId`, `status`, `reviewStatus`, `viewport`, `minMismatchPct`, `limit`, `offset`) |
| GET | `/captures/:id` | Capture with diagnostics and comparison configuration |
| POST | `/captures/review` | `{ captureIds, decision: approved or rejected or pending, comment }` |
| POST | `/promotions/preview` | Eligibility and revisions for `{ captureIds }` (no writes) |
| POST | `/promotions` | `{ items: [{ captureId, expectedRevision }], comment }`. Returns 409 on conflict and writes nothing |
| GET | `/references?projectId=` | Reference heads |
| GET | `/references/:headId/revisions` | Full revision history |
| POST | `/references/:headId/rollback` | `{ toRevision, expectedRevision, comment }` |
| GET | `/artifacts/:sha256` | Image bytes, integrity-checked |
| GET | `/audit` | Recent audit events |

Example: start a run and wait for it.

```bash
PROJECT=$(curl -s localhost:8080/api/projects | jq -r '.[0].id')
RUN=$(curl -s -X POST -H 'content-type: application/json' -H 'x-reviewer: ci' \
  -d '{"environment":"staging"}' localhost:8080/api/projects/$PROJECT/runs | jq -r .id)
until [ "$(curl -s localhost:8080/api/runs/$RUN | jq -r .status)" = completed ]; do sleep 5; done
curl -s "localhost:8080/api/captures?runId=$RUN&status=visual_change" | jq '.items[] | {key, viewport, mismatch_pct}'
```

Authentication is not implemented yet. Expose the API only on a trusted network or behind an authenticating reverse proxy.

## Access control

Access is by API token, with four roles. The server stays in open local mode until the first token exists; creating one turns enforcement on for every API route.

| Role | Can |
|---|---|
| `viewer` | Read projects, runs, captures, references, artifacts, the dashboard and the audit log |
| `editor` | Everything a viewer can, plus scenarios, scripts, settings, step groups, runs, schedules, the recorder and export/import |
| `reviewer` | Everything a viewer can, plus approve or reject captures, promote references and roll them back |
| `admin` | Everything, plus token management and retention |

```bash
npm run token -- create ci-storefront editor     # prints the token once; store it in your CI secrets
npm run token -- list
npm run token -- revoke ci-storefront
```

Tokens are stored as SHA-256 hashes. The last active admin token cannot be revoked. The web UI signs in with a token and keeps it in an HttpOnly cookie (`SameSite=Strict`). Set `COOKIE_SECURE=true` when the app is served over HTTPS. Under access control, the reviewer name comes from the token, and the `X-Reviewer` header is ignored.

## Scheduled runs

On the Dashboard, add a schedule to a project: an environment and an interval (5 minutes to 7 days). The first run starts at the next scheduler tick (within 30 seconds), then every interval. Schedules run only in servers with `WORKER_ENABLED=true`. Pausing a schedule stops it; resuming it waits one full interval rather than running every missed slot. Scheduled runs are attributed to `schedule:<id>` in the audit trail.

## CI

`scripts/vr-ci.mjs` runs one project against a server and sets the exit code from the results. It has no dependencies beyond Node 18+.

```bash
VR_TOKEN=$VR_CI_TOKEN node scripts/vr-ci.mjs --url https://vr.example.internal --project Storefront --env staging --tags smoke
```

| Exit code | Meaning |
|---|---|
| 0 | Every capture passed |
| 1 | At least one visual change, missing baseline, unstable capture, or failed script |
| 2 | Usage, network, authorization or server error; the tests did not reach a result |

A missing baseline counts as needing review, so a new capture fails the build until someone approves its reference. A GitHub Actions example:

```yaml
- run: node scripts/vr-ci.mjs --url ${{ vars.VR_URL }} --project Storefront --env staging
  env:
    VR_TOKEN: ${{ secrets.VR_CI_TOKEN }}
```

## Retention

Set `retentionDays` on a project (Projects → Environments, retention and step groups). `npm run retention` previews what would be deleted; `npm run retention -- --apply` deletes it. Or use Access → Preview cleanup in the UI.

- Finished runs older than the period are deleted, with their captures.
- Runs that sourced a promoted reference are kept, so the reference history stays traceable.
- Images that nothing references are removed when they are over a day old.
- Reference revisions and audit events are never deleted.

## Export and import

Projects → **Export** downloads one JSON file with the settings, scripts, capture keys and current reference images. Projects → **Import** creates a new project from such a file, with the references attributed to the importer. Sign-in profiles and their passwords are never exported: re-create them after an import. Scripts already present on disk are not overwritten, and a failed import leaves no partial files.

## Step debugging and groups

- **Debug steps** (scenario builder) loads the steps as they are now, including unsaved edits, into a live browser. Run the next step, run to the end, or skip a step. A failing step stops the sequence and keeps the cursor on it, so you can fix the step and retry. Nothing is written to the scenario.
- **Save steps as group** keeps a sequence of steps under a name in the project. **Insert group** copies it into any scenario. Inserted copies are independent of the group; capture keys must still be unique within each scenario.

## Backup and restore

`npm run backup -- <new-directory>` writes everything the app needs: every table as JSON with checksums, the artifact images, the scripts and a manifest. It refuses to overwrite an existing directory. It runs against any reachable PostgreSQL, so `pg_dump` is not required.

```bash
npm run backup -- ./backups/2026-12-17          # while the app is running
npm run restore -- ./backups/2026-12-17         # into an empty, migrated database; stop the app first
```

Restore checks each table's checksum and the schema version, and refuses to load into a database that already has projects. The `appdata` volume and the database are backed up by the same command, so they stay consistent with each other. Backups contain sign-in passwords only in encrypted form; keep `SECRET_KEY` with them, or the passwords cannot be used after a restore.

The older `pg_dump` route still works:


State is two things: PostgreSQL (metadata, reference history, audit) and the `appdata` volume (scripts and image objects). Back up both, from the same point in time.

```bash
# Backup
docker compose exec -T postgres pg_dump -U vr -Fc visual_regression > backup-$(date +%F).dump
docker run --rm -v visual-regression_appdata:/data -v "$PWD":/backup alpine \
  tar czf /backup/appdata-$(date +%F).tgz -C /data .

# Restore (stop the app first: docker compose stop app)
docker compose exec -T postgres pg_restore -U vr -d visual_regression --clean < backup-DATE.dump
docker run --rm -v visual-regression_appdata:/data -v "$PWD":/backup alpine \
  sh -c 'rm -rf /data/* && tar xzf /backup/appdata-DATE.tgz -C /data'
docker compose start app
```

Image objects are content-addressed. If metadata references an object that is missing from disk, reads fail loudly rather than returning a wrong image.

## Testing

```bash
npm test          # unit, PostgreSQL-backed, and end-to-end (needs Chrome; starts embedded PostgreSQL)
npm run typecheck
```

- `tests/compare.test.ts`, `tests/artifacts.test.ts`, `tests/stability.test.ts`: pixel accuracy, dimension handling, ignored regions, artifact integrity and atomicity, unstable classification, and threshold non-relaxation.
- `tests/references.test.ts`: selective and bulk promotion, all-or-nothing rejection, concurrent promotions of the same head, rollback history, and append-only enforcement.
- `tests/e2e.test.ts`: starts the real API process and demo site; checks first-run baselines, three consecutive zero-change repeats, the intentional visual change, per-viewport selective promotion, stale-review conflicts, cancellation with browser termination, and script-failure classification.

Not yet covered by automated tests: 20-consecutive-run repeatability across a wide scenario set, browser crash recovery, orphan recovery under a real killed worker, Docker rebuild persistence, and reference retention during cleanup (cleanup does not exist yet).

## Troubleshooting

- **`script failed to load: Cannot find package ...`**: the scenario imports a path that does not resolve from `SCRIPTS_DIR`. Use the relative path to `sdk/index.js` (`examples/seed-demo.mjs` computes it).
- **`readiness timeout` or a waiting-for-selector error in run detail**: the page did not reach the expected state. Check the item's console and request diagnostics, then fix `waitFor`. Do not raise timeouts to hide a broken page.
- **`unstable`**: the page kept changing between frames. `stability.changingRegions` on the capture shows where. Mask the dynamic element, freeze its source, or wait for the real end state.
- **Tiny differences on every run**: usually font rendering or a different browser build. Pin `BROWSER_KEY`, use the same Chrome everywhere, and avoid comparing across different OS font stacks.
- **Chrome fails to start in Docker**: `CHROMIUM_NO_SANDBOX=true` and `shm_size: 1gb` are already set in the image and Compose file.
- **Runs stuck in `queued`**: check `WORKER_ENABLED` and the server log. Items of cancelled runs are never claimed.
- **409 on promotion**: a reference changed since the capture was compared. Re-run the scenario or review again; the response lists the stale captures.

## Layout

```
src/server/                 Fastify API, worker, capture engine, comparison, storage, services
src/server/db/migrations/   Append-only SQL migrations (applied at startup)
src/client/                 React review, runs, projects, and reference UI
sdk/                        Capture SDK (plain ESM, no runtime dependencies)
demo-site/                  Deterministic demo storefront (DEMO_VARIANT=2 introduces an intentional change)
examples/                   Example scenario and seed script
scripts/                    Build helpers
tests/                      Vitest suites
```
