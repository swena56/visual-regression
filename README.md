# Visual Regression

A self-hosted visual regression workstation: author Puppeteer capture scripts, run them in isolated headless Chromium, review pixel differences side by side, and promote selected captures to reference images with a full, append-only history.

## Status

This covers **Phases 1, 2 and 3** of the product brief.

Changes are in [CHANGELOG.md](CHANGELOG.md), and what 1.0 leaves out is in [docs/ROADMAP.md](docs/ROADMAP.md). Limits and the reasons for current choices are in [docs/KNOWN-LIMITS.md](docs/KNOWN-LIMITS.md). Everything listed under "Built" is covered by automated tests (unit, PostgreSQL-backed, and end-to-end against real Chrome).

**Built**
- Projects with environments, viewports, comparison and stability settings (validated JSON).
- Scenarios backed by script files in `SCRIPTS_DIR`, with stable identifiers (UUIDs for scenarios and checkpoints, never names or paths).
- Capture SDK (`sdk/`): `defineScenario`, named checkpoints, masks, element and full-page captures, `ignoreRegions`.
- Deterministic capture pipeline: pinned Chromium flags and device scale factor, timezone and locale, seeded `Math.random`, optional frozen `Date`, reduced motion, animation and transition freezing, lazy-image loading, font and image readiness, masks, and consecutive-frame stability checks with bounded retries.
- Unstable captures are classified `unstable` with the reason and the regions that kept changing. Thresholds are never relaxed automatically.
- Pixel comparison (Pixelmatch on Sharp-decoded RGBA): changed pixel count and percentage, per-pixel tolerance, anti-aliasing option, ignored regions with raw and masked statistics, images of different sizes compared without resizing (lined up at the top, and again below a section that was inserted or removed; whatever only one of them has counts as changed, and a size change never passes), connected changed-region bounding boxes, and the exact comparison configuration stored on each capture.
- Content-addressed artifact store (SHA-256), atomic writes (temp file, fsync, verify, rename), deduplication, and read-time integrity checks.
- Run queue on PostgreSQL (`FOR UPDATE SKIP LOCKED`), priorities, configurable concurrency, one browser process and browser context per run item, heartbeats, orphan recovery, cancellation that SIGKILLs the browser process, script timeouts, and retries only when an attempt produced no captures.
- Failure classes kept distinct: `passed`, `visual_change`, `missing_reference`, `unstable`, `script_failure`, `infra_failure`, `timed_out`, and run-level `cancelled`.
- Diagnostics per run item: a timeline of steps, navigation, failed requests, console and page errors, plus a screenshot, the step and the line when a script fails.
- Review workspace: filterable capture list, side-by-side, three-panel (reference, current, diff), overlay with opacity, draggable slider, blink, fit and 100% zoom, synchronized scrolling, changed-region navigation, and keyboard shortcuts.
- Transactional reference promotion: selective, bulk, and filter-based selection; eligibility preview; stale-review detection; all-or-nothing writes; per-head row locks; a confirmation summary showing current and proposed revisions.
- Immutable reference revision history (a database trigger rejects `UPDATE` and `DELETE`), rollback that appends a new revision, and an audit log of sensitive operations.
- Monaco code editor with JavaScript and TypeScript checking, Puppeteer and SDK autocomplete (declarations served by the API), `env.` completion from project variables, format, and find and replace (built in).
- Visual scenario builder: 23 step types (navigate, click, enter text, select, check, hover, key press, scroll, waits, sign-in, cookies and storage, network mock, mask, assertions, capture, step group, custom JavaScript), drag-and-drop ordering, duplicate, live generated code. Any step except a capture can be marked optional: if it fails (a cookie banner that only sometimes appears, say), the run logs it and continues. Steps compile to a normal ES module; the file records its own step model and a body hash.
- Custom code is detected, not discarded: a script edited by hand becomes read-only in the builder, with a clear notice and explicit choices to keep the code as one step or start over.
- Reusable sign-in profiles. Passwords are encrypted with AES-256-GCM (key from `SECRET_KEY`), returned only as a flag, and resolved on the server at run time, so they never appear in scripts or API responses.
- Session sign-in from a pasted cURL command, an alternative to filling a login form: copy a request to your app as cURL from a signed-in browser and paste it into a profile. The server keeps only the cookies, encrypted like passwords, and sets them for the request's host before the scenario runs. Other headers such as `Authorization` are not replayed, because Chromium would send them to every origin. An optional success selector fails the run clearly when the session has expired.
- Script revision history: every save is kept (append-only, enforced by trigger). View and restore; restoring appends a revision.
- Network mocking (`mockResponse`) and run-wide masks (`mask`) usable from scripts and the builder.
- Interactive recorder: **Record** opens a headless browser for the chosen environment and viewport, streams a live view, and records clicks, typing, key presses, scrolling, navigation and checkpoints as builder steps. Mask mode marks elements without clicking them; inspect mode lists the selector candidates for an element, each with its match count, so you can pick a unique one. Each recorded step can be tested on the live page, have its selector edited, or be removed. Steps join the scenario only when you choose "Add to scenario".
- Recorder limits: sessions live in server memory (a restart ends them), at most `RECORDER_MAX_SESSIONS` run at once (default 2), idle sessions close after 10 minutes, and navigation is limited to the environment's origin.
- React + Vite + Tailwind client served by the API process; light and dark themes persisted in localStorage.

**Also built** (each has its own section below)
- Step-by-step debugging of scenario steps and reusable step groups.
- Access control with API tokens and `viewer`, `editor`, `reviewer` and `admin` roles. Until the first token is created the app runs in open local mode and trusts the reviewer name typed in the UI, so keep it on a private network until then.
- Works on a phone and a tablet: check runs, approve changes and edit steps. Editing code, recording, picking selectors and debugging need a larger screen.
- Dashboard with per-project status, schedules (fixed interval or cron in a time zone), and recent runs.
- Scenarios with a table, one run per row; screen sizes with their own colours, language and pixel density; a grid for approving many new screenshots.
- CI runner (`scripts/vr-ci.mjs`), storage retention with a cleanup preview, backup and restore, and project export and import.
- HTTPS (`npm run cert` for a local certificate), a command palette that finds projects, runs and pages (`Ctrl+K`), light and dark themes, and UI clean-up prompts built from a capture, optionally analysed by Claude.

**Not built yet** (called out so nothing looks like a silent gap)
- Redis and BullMQ. The queue lives in PostgreSQL, which removes an infrastructure dependency. Revisit it when workers run on separate machines.
- Server-Sent Events. The UI polls every 1.5 to 2 seconds.
- A virtual machine or container per script. Each scenario runs in a process and sandbox of its own ([docs/EXECUTION.md](docs/EXECUTION.md#isolation)), which share the kernel with the server.
- Local user accounts with passwords (people sign in with SSO or a token), notifications by email, S3-compatible storage, a second browser engine, and live screenshot preview while authoring. See [docs/ROADMAP.md](docs/ROADMAP.md).

## Quick start (Docker)

```bash
cp .env.example .env          # set POSTGRES_PASSWORD and SECRET_KEY
docker compose up -d --build
open http://127.0.0.1:8765
```

Or use `./run.sh`, which builds, starts and waits until everything is healthy. `./run.sh token create <name> <role>` creates an access token, and `./run.sh help` lists the rest.

Create your first project in the UI (Projects, then New project) and add an environment whose `baseUrl` is reachable from inside the container.

This starts the database, the server (`app`), and the `worker` that runs the scenarios. If `docker compose ps` shows the worker restarting, see [the runbook](docs/RUNBOOK.md#the-worker-refuses-to-start).

The Compose file binds the app to `127.0.0.1` on the host. Named volumes `pgdata` and `appdata` hold all state; rebuilding the image does not touch them.

With `APP_BIND` set to another address, the server refuses to start until sign-in is set up, because anyone who can reach it would be an administrator. Create the first token before starting it:

```bash
docker compose run --rm app npm run token -- create admin admin
```

Inside the container, the command-line tools run from the compiled build, so they need no dev dependencies:

```bash
docker compose exec app npm run token -- create admin admin
docker compose exec app npm run backup -- /data/backups/2026-12-18
```

To try it with the demo shop, run it on the host so the container can reach it, and seed from inside the container:

```bash
DEMO_HOST=0.0.0.0 npm run demo:site
docker compose exec -e API_URL=http://127.0.0.1:8765 -e DEMO_URL=http://host.docker.internal:4040 app node examples/seed-demo.mjs
```

## Local development

Requirements: Node.js 22 (the version the Docker image uses; see `.nvmrc`) and PostgreSQL 13+ (or Docker for the database only).

```bash
npm install                 # downloads Chrome for Testing via Puppeteer
docker compose up -d postgres
export DATABASE_URL=postgres://vr:change-me@127.0.0.1:5432/visual_regression
npm run migrate
npm run dev                 # API on :8765, Vite on :5173 (proxies /api)
npm run demo:site           # demo storefront on :4040
node examples/seed-demo.mjs # creates the "Demo Shop" project and its scenario
```

Open http://127.0.0.1:5173, go to **Projects → Demo Shop → Run all scenarios**, then review in **Review**.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `DATABASE_URL` | `postgres://vr:vr@localhost:5432/visual_regression` | PostgreSQL connection |
| `DATA_DIR` | `./data` | Artifacts (`objects/`) and temp files (`tmp/`) |
| `SCRIPTS_DIR` | `$DATA_DIR/scripts` | Scenario script files |
| `HOST` / `PORT` | `127.0.0.1` / `8765` | Listen address |
| `PUBLISHED_HOST` | `HOST` | Address people reach the server on, when `HOST` differs (Compose sets it from `APP_BIND`) |
| `ALLOW_OPEN_ACCESS` | `false` | Start without any sign-in on an address other machines can reach |
| `PUBLIC_URL` | unset | Address people open in the browser, for links in commit statuses |
| `GITHUB_TOKEN` / `GITHUB_API_URL` | unset / `https://api.github.com` | Report results on commits (see CI). In Compose: `VR_GITHUB_TOKEN`, `VR_GITHUB_API_URL` |
| `NOTIFY_WEBHOOK_URL` | unset | Turns on notifications and sends them here (see Notifications) |
| `NOTIFY_FORMAT` | `json` | `slack` for a Slack or Mattermost webhook |
| `NOTIFY_RUNS` | `scheduled` | `all` also reports runs started by people and CI |
| `NOTIFY_WEBHOOK_SECRET` | unset | Signs each message; 16+ characters |
| `BACKUP_DIR` | unset | Turns on automatic backups into this folder |
| `BACKUP_COPY_DIR` | unset | A second folder, on another disk or machine, for a checked copy of each automatic backup. It has to exist |
| `BACKUP_INTERVAL_HOURS` / `BACKUP_KEEP` | `24` / `7` | How often, and how many automatic backups to keep |
| `RETENTION_INTERVAL_HOURS` | `0` (off) | Hours between automatic clean-ups of runs past their project's retention period |
| `SCRIPT_MEMORY_MB` | `1024` | Memory limit for the process that runs one scenario's script |
| `RUN_MEMORY_MB` / `RUN_CPU_SECONDS` | `4096` / `0` (none) | Limits for one scenario with its whole browser. Linux only |
| `SCRIPT_SANDBOX` | `auto`, in Docker `required` | Keep scripts away from the server's files with bubblewrap: `auto` where it works, `required`, or `off` ([docs/EXECUTION.md](docs/EXECUTION.md)) |
| `WARM_BROWSER_MINUTES` | `10` | How long one browser waits, open, for the next scenario. `0` saves about 450 MB, and each scenario starts about 2 s later |
| `MAX_ITEM_ATTEMPTS` | `2` | Attempts of a scenario when the browser, the worker or the server fails |
| `ORPHAN_TIMEOUT_MS` | `60000` | Without a sign of life for this long, a worker loses its scenario to another one |
| `SHUTDOWN_GRACE_MS` | `5000` | How long a stopping server lets scenarios finish before handing them back to the queue |
| `WORKER_CONCURRENCY` | `1` | Browser runs in parallel |
| `WORKER_ENABLED` | `true` | Set `false` on an API-only process, and run `npm run worker` elsewhere with the same database and `DATA_DIR` |
| `CHROMIUM_PATH` | Puppeteer's Chrome | Use a specific browser binary |
| `TLS_CERT_FILE` / `TLS_KEY_FILE` | unset | PEM certificate and key; when both are set the server speaks HTTPS on `PORT` |
| `TLS_RELOAD_SECONDS` | `60` | How often to check the certificate files for a renewal |
| `HTTP_REDIRECT_PORT` | unset | With TLS on, a plain-HTTP port that redirects to HTTPS |
| `ANTHROPIC_API_KEY` | unset | Turns on **Analyze with Claude** for UI clean-up prompts (or set `AI_ASSIST=true` after `ant auth login`; `AI_ASSIST=false` turns it off) |
| `AI_DAILY_LIMIT` | `50` | Most Claude analyses per rolling 24 hours, across the server. `0` turns analysis off |
| `COOKIE_SECURE` | `true` with TLS, else `false` | Adds `Secure` to the sign-in cookie |
| `CHROMIUM_NO_SANDBOX` | unset | Set `true` in containers without user namespaces |
| `BROWSER_KEY` | `chromium-pinned` | Identifies the browser build for reference heads. Pin it per deployment |
| `SECRET_KEY` | unset | Encrypts sign-in profile passwords (AES-256-GCM). Required to save a profile; 16+ characters. Losing it makes stored passwords unrecoverable |
| `RECORDER_MAX_SESSIONS` | `2` | Concurrent interactive recorder browsers |
| `ORPHAN_TIMEOUT_MS` | `60000` | Heartbeat age after which a claimed item is recovered |
| `DEFAULT_TIMEZONE` / `DEFAULT_LOCALE` | `UTC` / `en-US` | Defaults for new projects |

The server checks all of these at startup and lists every invalid value at once.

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

Most of these can be edited under **Projects → Settings**: environments, screen sizes, clock, seed, time zone, locale, comparison, variables, steadiness, time limit, branches and retention. The rest is set through the API. A screen size that a scenario still uses cannot be removed. Projects created in the UI start with a fixed clock and random seed unless you clear that option; projects created through the API do not. Environment addresses must start with `http://` or `https://`.

A site with a self-signed certificate fails with `net::ERR_CERT_AUTHORITY_INVALID`. Tick **Ignore certificate errors** next to its environment, or set `"ignoreCertificateErrors": true` beside its `baseUrl`. It applies to everything the browser loads in runs of that environment and in the recorder, and to the test data request; requests a script makes itself with `fetch` still check certificates. Use it only on a network you trust.

### Getting a project to work

- **Check address**, next to each environment, opens it with the browser that will test it and says what is wrong. Remember that `localhost` means the machine or container that runs the tests.
- **Find pages**, under **Add pages**, lists what the start page links to and what `sitemap.xml` names, on the same site, up to 100 pages. It follows no links and clicks nothing. Pages that differ only in an id are listed once, and addresses that sign out or delete are left out.
- **Check sign-in**, on a sign-in profile, signs in and shows the page. Give the profile a success selector, so that a run notices when pasted cookies have expired. With **Signed out when this is visible**, every capture checks it too, and a login page never becomes a reference.
- The project page lists what is left to do, and names scenarios that never take a picture.
- When two scenario runs cannot reach the site and none has worked, the rest of the run is not tried. It fails with the same reason, and **Retry failed** repeats all of it.

`maxMismatchPct` defaults to `0`, so any changed pixel is a visual change. Raise it only deliberately, per project, and record why.

**Secret variables.** Keys and tokens a script needs belong under **Secret variables** on the project page, not in `env`. Scripts read both as `env.NAME`. Secret values are encrypted with `SECRET_KEY`, replaced by `[secret]` in stored logs and errors, never returned by the API, and left out of exports. Hiding them in logs is a safety net: a script can still print a changed form of the value.

**Archiving.** **Archive** on a project or scenario stops it from running, schedules included, and takes it out of lists. Runs, references and scripts are kept, and it can be restored from the same page.

**Deleting a project.** **Delete project** (project menu, admin role) asks for the project's name and then removes the project with its scenarios, runs, schedules, references and their history. It cannot be undone except from a backup. Scripts the builder generated are deleted; hand-written ones, and any another project uses, are kept. Images nothing else uses go with the next clean-up. A run in progress has to finish or be cancelled first.

## Adding pages

To capture pages as they are, open the project and choose **Add pages** (an empty project shows the form straight away). Paste one path or address per line, with an optional name after a comma:

```
/
/products, Product list
/account
```

Pick the screen sizes, full page or visible area, an optional sign-in profile, and selectors to hide. **Add pages and run** creates one scenario per page and starts a run of just those. When it finishes, **Review new screenshots** opens them all selected, ready to promote. If any line has a problem, nothing is created. If the server answers a page with an error such as 404, the run says so; check the address before approving that screenshot. Pages the project already captures in a builder scenario are skipped; pages opened by hand-written scripts are not detected. Each page becomes a normal scenario, so you can add clicks or waits later in the studio.

## Writing scenarios

A scenario is an ES module in `SCRIPTS_DIR` that default-exports `defineScenario`. Import the SDK by its package name: at startup the server writes `@visual-regression/sdk` into `SCRIPTS_DIR/node_modules`, pointing at its own `sdk/`, so the import works in any subfolder and after the server moves. Older scripts that import `sdk/index.js` by a relative path keep working; exports rewrite them to the package name on import.

```js
import { defineScenario } from '@visual-regression/sdk';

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

- Open a page before the first checkpoint. A capture taken on an empty tab or on the browser's error page fails with a `script_failure`, so a blank image can never become a reference. The recorder adds the opening step for you.
- Checkpoint keys name the references. Rename one with **Rename** on the References page, or by changing the key of its step in the builder: the references, their history and past captures follow. In hand-written code, use **Rename** too; it changes `capture('name')` in the script. If the script builds the name (`` capture(`cart-${x}`) ``), change the script first, then rename the reference to match. A checkpoint from a linked step group has to be unlinked first. Restoring an older script revision brings its old key back; rename the reference back to match. Renaming a scenario changes nothing.
- `waitForReady` is the readiness step: document load, fonts, lazy images (scrolled through once), and the listed selectors. A failure there is a `script_failure`, not a visual result.
- Each `capture` runs stability checks before comparing: consecutive frames must match under the project's stability policy, up to `maxAttempts`.
- Make the application's data deterministic. The harness provides a seeded `Math.random` and optionally a frozen clock; it does not fabricate server data.

### One scenario for many things: a table

A catalogue, a list of games, the same form for ten countries: the steps are the same and only a value differs. Give the scenario a table (**Table…** in the scenario's menu, or **Table** in its settings), pasted from a spreadsheet or as CSV. Each row becomes a scenario run of its own, with its own time limit, result, diagnostics and **Retry failed**.

```
row,game,tags
chess,Chess,quick
go,Go,
```

- The first column names the row: letters, digits, dashes and underscores. At most 300 rows.
- Steps use a value as `{{row.game}}`, in text, addresses and selectors. In scripts it is `row.game`. A column that does not exist is an error when saving, not an empty text during the run.
- Checkpoints are named after the row and the step, such as `chess.lobby`. References of scenarios without a table keep their names.
- A column called `tags` selects single rows: `--tags quick` runs only those, for example after a deploy, while a schedule without tags runs all of them. A tag of the scenario itself still means every row.
- A row that is taken out is reported as not captured until its references are retired. Renaming a row starts over with new references.
- The recorder and the debugger ask which row to use.

### Dark mode, language and dense screens

These belong to a screen size. Add one such as `desktop dark` under **Projects → Settings → Screen sizes**, choose its colours, pixel density and language, and tick it in the scenarios that should use it. It has references of its own, so nothing that is approved has to be approved again.

- **Colours** answer the page's `prefers-color-scheme`. A page that keeps its theme elsewhere, such as in a cookie or in local storage, needs a step that sets it.
- **Pixel density** 2 gives pictures with four times as many pixels: they take longer to compare and more space to keep. Rectangles in `ignoreRegions` are in pixels of the picture.
- **Language** sets `navigator.language`, the `Accept-Language` header, and number and date formats. Blank means the project's.
- Changing the colours, density or language of a screen size that has references makes Review ask before it replaces them.

## HTTPS

The server can terminate TLS itself. For local or LAN use, create a self-signed certificate (needs `openssl`, which ships with Git for Windows):

```bash
npm run cert                       # writes data/tls/cert.pem and data/tls/key.pem for localhost
npm run cert -- --host vr.lan      # add more host names or IPs; --force replaces an existing pair
TLS_CERT_FILE=data/tls/cert.pem TLS_KEY_FILE=data/tls/key.pem HTTP_REDIRECT_PORT=8080 npm start
```

Browsers warn about a self-signed certificate until you trust it. For anything shared, use a real certificate, or keep TLS on a reverse proxy and leave these unset. With TLS on, responses carry `Strict-Transport-Security` and the sign-in cookie is `Secure`.

Renewed certificates are picked up without a restart: the server checks both files every `TLS_RELOAD_SECONDS` (default 60) and reloads at once on `SIGHUP` (`docker compose kill -s HUP app`; not on Windows). A new pair is used only if it parses and the key matches the certificate; otherwise the server keeps serving the current pair and logs why. That makes it safe to point the variables at certbot's `live/` files. There is no built-in ACME client.

## Editing scenario scripts

Open **Projects**, pick a project, then **Open** on a scenario. The studio fills the window: the steps are on the left, the settings of the chosen step on the right. **Add step** (or `/`) lists every kind of step. **Code** and **History** show the script and its saved revisions, and **Record** and **Debug** use a live page. The code generated from the steps is at the bottom, closed until you open it. From the Review page, **Edit script** (or `e`) opens the studio for the scenario that made the selected capture.

## The Review page

**Many new screenshots.** The link on a finished run (**Review 146 new screenshots**) opens them as a grid of large pictures, all ticked. Untick what looks wrong and promote the rest. **Open** shows one in full size, and Back returns to the grid with the ticks as they were. **Show as a list** and **Show as a grid** switch by hand. Very tall pages show only their top there, and say so.

Captures are listed with the most severe change first and those that passed last; **Filter and sort** has other orders, and remembers yours. The count above the list covers only captures that need a decision. The sidebar is narrow on this page; its button widens it.

The screenshots take most of the window. The line above them names the checkpoint and says what changed; warnings that affect your decision (unstable, compared with an older reference, other browser version, no reference yet) are always shown there. Everything else about the capture is in the details panel (`i`). The buttons under the image decide on the open capture, or on all selected ones. `?` lists the keyboard shortcuts.

On a phone, tap a capture in the list to open it, pinch to zoom, and use Back to return to the list. One image is shown at a time: the highlights, a slider, the reference or the current one.

### What changed, and how much it matters

A run also records the page behind each screenshot: its visible elements, their text, position and main styles. From that, a change shows what happened, for example *button#pay removed: "Pay now"*. The details panel (`i`) lists every element that changed; choose one to see it on both images, or click a changed region in the image to see its cause.

Changes are rated **high** (a control or heading was removed, the page became wider, or a quarter of the image changed), **low** (under 0.1% of the pixels, and no element changed) or **medium** (everything else). The panel names the rule that applied. Sort by severity to see the worst first, or by component to decide about one header across many pages at once.

The rating helps you review. It never decides whether a capture passes: that depends on the pixels alone. A change has no rating when the page behind its reference is not known, which is the case for references made before this was added. They get one with the next run that matches them exactly.

For an unstable page, the panel names the element that keeps changing. **Mask** adds it to the capture step as a new script revision (editor role). In a hand-written script or a shared step group nothing is changed for you: you are shown what to add and where. After masking, the next run may need one new approval, because the mask itself changes the image.

### A checkpoint that is noisy

**More actions → Limits and setting aside** (reviewer role) has two ways to deal with one unreliable checkpoint without making the whole project less strict. Both apply to all its screen sizes, from the next run on, and are in the audit log.

- **Limits**: its own allowed difference and colour tolerance, with a reason. Each capture stores the values it was compared with.
- **Set aside**: until a date (90 days at most) and with a reason, it is still captured and listed but does not make a run fail. A script that fails and a page that is not captured still count, and a run in which everything is set aside is `incomplete`. Results of earlier runs do not change. Insights lists what is set aside.

## Insights

**Projects → Insights** shows, for the last 14 to 365 days: checkpoints that are unreliable, components that change most, how long decisions take, how long scenarios run, and how much is covered. Everything is counted from stored runs, so runs deleted by retention are missing. *Came and went* means a checkpoint changed once and passed again right after, against the same reference and with the same script; the elements that differed are named.

## UI clean-up prompts

In the Review page, **UI prompt** in the menu at the top right (or `u`) turns the selected capture into a prompt for a coding agent. **Quick prompt** is built from the capture details (changed regions, masks, viewport, reviewer comment) with no network call. **Analyze with Claude** sends the screenshot, and the diff image when there is one, to `claude-opus-5-5` from the server, and returns a prioritised list of specific fixes. Only the images and capture details are sent, never environment variables or sign-in passwords. It needs Claude credentials on the server: `ant auth login` plus `AI_ASSIST=true`, or `ANTHROPIC_API_KEY`.

Cost controls: analysis needs the editor, reviewer or admin role (viewers get the quick prompt). Each capture's result is saved, so reopening the dialog shows it again at no cost; **Analyze again** asks Claude for a fresh one. The server allows `AI_DAILY_LIMIT` analyses per rolling 24 hours (default 50), and the dialog shows how many have been used. **Cancel** stops waiting, though a request that already reached Claude still finishes on the server and is saved. Each analysis is recorded in the audit log.

## Reviewing and promoting

1. Filter the Review page by status, review state, viewport, or minimum diff percentage.
2. Use `j` and `k` to move, `1` to `8` to switch comparison modes (`m` cycles them), `0` to fit to screen, `w` or `h` to fit width or height, `9` for 100%, the mouse wheel to zoom at the pointer, `n` and `Shift+N` for changed regions, and `f` for full screen. Press `?` for the full list, `/` to search, and `Ctrl+K` to jump to a project, run or page.
3. Approve (`a`) or reject with a comment (`r`; Enter confirms, Esc cancels). `d` defers a capture and moves on. With guided review on (the default), a decision moves to the next capture that still needs one. `Ctrl+Z`, or **Undo** in the message, takes back the last approval or rejection. Reviews are recorded on the capture. Approving does not change the reference: once a run is decided, the link at the bottom promotes everything approved.
4. Select captures (`x`, the checkboxes, or Shift-click for a range) and press `p`. The dialog previews each change: current revision, proposed image, and eligibility. Ineligible captures (failed, unstable, already promoted, or stale) are listed and excluded. `Shift+P` approves and then promotes.
5. Confirm. Promotion runs in one transaction. If any reference moved since the comparison, nothing is written and the dialog shows exactly which captures conflict.

Reference history is in **References**. Restoring an earlier revision appends a new revision that points at the old image.

## HTTP API

All routes are under `/api`. Once access control is on (see below), send `Authorization: Bearer <token>`. Before the first token exists, the server runs in open local mode and attributes writes from `X-Reviewer`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Liveness and database check |
| GET | `/monitor` | Workers, queue and what is running |
| GET | `/runs/:id/events`, `/runs/:id/stream` | The log of a run after line `?after=`, or as server-sent events |
| GET | `/run-items/:id/diagnostics`, `/run-items/:id/trace` | Everything known about one scenario run, and its trace file |
| POST | `/maintenance/integrity` | Check every reference image in use (admin role) |
| GET / POST | `/projects` | List or create projects |
| GET | `/projects/:id` | Project with scenarios |
| PUT | `/projects/:id/settings` | Replace settings (validated) |
| PUT | `/projects/:id/archived`, `/scenarios/:id/archived` | `{ archived }`: archive or restore. `GET /projects?archived=true` lists archived projects |
| DELETE | `/projects/:id` | `{ name }`: delete the project for good. The name must match (admin role) |
| DELETE | `/scenarios/:id` | `{ name }`: delete the scenario with its captures and references for good (admin role) |
| PUT / DELETE | `/projects/:id/secrets/:name` | Set `{ value }` or delete a secret variable. Values are never returned |
| GET | `/maintenance` | Automatic backup and clean-up: settings, last success and last error (admin) |
| GET | `/scripts` | Script files under `SCRIPTS_DIR` |
| POST | `/projects/:id/scenarios` | Register a scenario (`createTemplate: true` writes a starter script) |
| GET | `/projects/:id/pages` | Pages the project's builder scenarios already capture |
| POST | `/projects/:id/pages` | Add pages and start a run: `{ pages: [{ path, name? }], viewports, environment, fullPage?, profile?, hide? }`. All or nothing |
| PATCH | `/scenarios/:id` | Rename, retag, or change viewports |
| PUT | `/scenarios/:id/table` | Set the scenario's table: `{ table: { columns, rows } }`, or `null` to remove it |
| GET / PUT | `/scenarios/:id/script` | Read or atomically replace the script file |
| POST | `/projects/:id/runs` | Start a run: `{ environment, scenarioIds?, tags?, viewports?, priority?, git?: { repository, commit, branch, buildUrl, baseCommits } }` |
| GET | `/runs?projectId=` | Recent runs, each with its `outcome` (`queued`, `running`, `cancelled`, `failed`, `incomplete`, `needs_review`, `reviewed` (decided, but a difference was not promoted) or `passed`) and the counts `toReview`, `notPromoted`, `failed` and `missing` |
| GET | `/runs/:id` | Run with its outcome, items, diagnostics, and capture counts by status |
| GET | `/runs/:id/verdict` | `pass`, `fail`, `incomplete` or `pending` for the whole run, with reasons and counts |
| POST | `/runs/:id/cancel` | Cancel queued items and terminate running browsers |
| POST | `/runs/:id/retry` | Repeat what failed or was unstable in a finished run |
| GET | `/captures` | Filtered captures (`projectId`, `runId`, `status`, `reviewStatus`, `viewport`, `minMismatchPct`, `aside`, `superseded`, `limit`, `offset`) |
| GET | `/captures/:id` | Capture with diagnostics and comparison configuration |
| GET / POST | `/captures/:id/ignored-areas` | List the areas later runs do not compare for this checkpoint and screen size, or add one: `{ x, y, width, height, reason? }` in image pixels (reviewer role) |
| DELETE | `/ignored-areas/:id` | Compare the area again from the next run on (reviewer role) |
| GET | `/captures/:id/checkpoint` | The limits of its checkpoint, and whether it is set aside |
| PUT | `/captures/:id/limits` | `{ maxMismatchPct, colorThreshold, reason }`; null for the project's value (reviewer role) |
| PUT / DELETE | `/captures/:id/aside` | `{ until, reason }`: set the checkpoint aside, or count it again (reviewer role) |
| POST | `/captures/:id/mask` | `{ selector }`: mask an element that kept the page from settling (editor role) |
| POST | `/captures/review` | `{ captureIds, decision: approved or rejected or pending, comment }` |
| POST | `/promotions/preview` | Eligibility and revisions for `{ captureIds }` (no writes) |
| POST | `/promotions` | `{ items: [{ captureId, expectedRevision }], comment }`. Returns 409 on conflict and writes nothing |
| GET | `/references?projectId=` | Reference heads |
| GET | `/references/:headId/revisions` | Full revision history |
| POST | `/references/retirement` | `{ headIds, retired, comment? }`: retire pages removed on purpose, or bring them back (reviewer role) |
| POST | `/references/:headId/rename` | `{ key }`: rename the checkpoint in the script and in all of its references (editor role) |
| POST | `/references/:headId/rollback` | `{ toRevision, expectedRevision, comment }` |
| GET | `/artifacts/:sha256` | Image bytes, integrity-checked |
| GET | `/audit` | Recent audit events |

Example: start a run and wait for it.

```bash
PROJECT=$(curl -s localhost:8765/api/projects | jq -r '.[0].id')
RUN=$(curl -s -X POST -H 'content-type: application/json' -H 'x-reviewer: ci' \
  -d '{"environment":"staging"}' localhost:8765/api/projects/$PROJECT/runs | jq -r .id)
until [ "$(curl -s localhost:8765/api/runs/$RUN | jq -r .status)" = completed ]; do sleep 5; done
curl -s "localhost:8765/api/captures?runId=$RUN&status=visual_change" | jq '.items[] | {key, viewport, mismatch_pct}'
```

Until the first API token is created the API runs in open local mode with no authentication (see Access control below). Create a token before exposing the server.

## Access control

People sign in with single sign-on (any OpenID Connect provider) or an API token; CI uses tokens. There are four roles. The server stays in open local mode until the first token exists or single sign-on is configured; either one turns enforcement on for every API route. The first token has to be an `admin` token. Created on the Access page, it also signs that browser in.

| Role | Can |
|---|---|
| `viewer` | Read projects, runs, captures, references, artifacts, the dashboard and the audit log |
| `editor` | Everything a viewer can, plus scenarios, scripts, settings, step groups, runs, schedules, the recorder and export/import |
| `reviewer` | Everything a viewer can, plus approve or reject captures, promote references and roll them back |
| `admin` | Everything, plus token management, retention and deleting projects |

```bash
npm run token -- create ci-storefront editor     # prints the token once; store it in your CI secrets
npm run token -- create contractor viewer --expires-days 30
npm run token -- list
npm run token -- revoke ci-storefront
```

A viewer, editor or reviewer token can be limited to projects on the Access page (`projectIds` in the API). It then works for those only. What that does and does not separate is in [docs/EXECUTION.md](docs/EXECUTION.md#projects-and-access).

Tokens are stored as SHA-256 hashes. The last active admin token cannot be revoked. A token can expire (`--expires-days`, or **Expires** on the Access page, which suggests 90 days): after that it signs no one in, and a sign-in cookie never lasts longer than its token. Expired tokens still count as existing, so the server never falls back to open local mode because tokens lapsed. If every admin token has expired, create a new one with `npm run token -- create` on the server. The web UI signs in with a token and keeps it in an HttpOnly cookie (`SameSite=Strict`). `COOKIE_SECURE` defaults to on when the server runs with TLS; set it to `true` yourself when HTTPS ends at a reverse proxy. Under access control, the reviewer name comes from the token or the signed-in user, and the `X-Reviewer` header is ignored. Every sign-in is written to the audit log (`session.sign_in`, with the method and role).

### Single sign-on (OIDC)

Register the app with your identity provider (Microsoft Entra ID, Google Workspace, Okta, Auth0, Keycloak, Authentik, GitLab, or any other OpenID Connect provider) as a confidential web application with the redirect URI `https://<your-host>/api/auth/oidc/callback`, then set:

| Variable | Example | Purpose |
|---|---|---|
| `OIDC_ISSUER` | `https://login.example.com/realms/main` | Issuer URL; `/.well-known/openid-configuration` must be under it |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | | Client credentials from the provider (the secret may be omitted for a public client) |
| `OIDC_REDIRECT_URL` | `https://vr.example.com/api/auth/oidc/callback` | Exactly as registered |
| `OIDC_ROLE_CLAIM` | `groups` (default) | ID-token claim with group or role names; add the matching scope with `OIDC_SCOPES` if the provider needs one |
| `OIDC_ROLE_MAP` | `vr-admins=admin,vr-reviewers=reviewer,engineering=editor,*=viewer` | Claim value to role, first match wins; `*` matches anyone. Users with no match are refused |
| `OIDC_NAME_CLAIM` | `email` (default) | Name shown in the audit trail |
| `OIDC_SCOPES` | `openid email profile` (default) | Requested scopes |
| `OIDC_SESSION_HOURS` | `8` (default) | How long a sign-in lasts |

The sign-in page then shows **Sign in with single sign-on**. The server runs the authorization code flow with PKCE, checks the ID token's signature against the provider's published keys, its issuer, audience, expiry and nonce, and keeps only a hashed session secret (`user_sessions` table). `SECRET_KEY` must be set; it signs the short-lived cookie that carries the sign-in state between the redirect and the callback. The role is taken at sign-in: a group change at the provider applies at the next sign-in. Signing out ends the session here, not at the provider. API tokens keep working alongside single sign-on, for CI and for break-glass admin access.

## Scheduled runs

On the Dashboard, open a project's schedules and add one: an environment and either an interval (5 minutes to 7 days) or a cron expression in a time zone. An interval schedule's first run starts at the next scheduler tick (within 30 seconds), then every interval.

A cron schedule has five fields, `minute hour day-of-month month day-of-week`, evaluated in an IANA time zone (default `UTC`; the form suggests the browser's zone). Fields accept `*`, numbers, ranges, lists, steps and names: `0 6 * * mon-fri` runs at 06:00 on weekdays, `*/30 8-18 * * *` every half hour during the working day, `0 2 1 * *` at 02:00 on the 1st. When both day fields are restricted, either one matching is enough, as in classic cron. A wall-clock time skipped by a daylight-saving jump does not fire that day; one repeated by the jump back fires twice. Expressions that would fire more often than every 5 minutes are refused. The API takes `{"environment": "staging", "cron": "0 6 * * 1-5", "timezone": "Europe/Berlin"}` instead of `intervalMinutes`, and `PATCH /api/schedules/<id>` can switch a schedule between the two kinds. Schedules run only in servers with `WORKER_ENABLED=true`. Pausing a schedule stops it; resuming it waits one full interval rather than running every missed slot. Scheduled runs are attributed to `schedule:<id>` in the audit trail. If a start fails (the environment was removed, the project has no scenarios), the dashboard shows the reason under the schedule until the next successful start.

## CI

`scripts/vr-ci.mjs` runs one project against a server and sets the exit code from the results. It has no dependencies beyond Node 18+.

```bash
VR_TOKEN=$VR_CI_TOKEN node scripts/vr-ci.mjs --url https://vr.example.internal --project Storefront --env staging --tags smoke
```

| Exit code | Meaning |
|---|---|
| 0 | Everything ran and every capture passed |
| 1 | At least one visual change, missing baseline, unstable capture, or failed script |
| 2 | No result: the run was cancelled, did not finish or took no captures, or there was a usage, network, authorization or server error |

**When the connection fails.** Requests are repeated for up to two minutes (`VR_RETRY_SECONDS`), so a restart of the server does not fail the build. Starting a run carries an `Idempotency-Key`, so a repeated request never starts a second run. Your own clients can send that header too.

**Missing pages.** A run that finishes without capturing an approved page of the scenarios it ran is `incomplete` (exit code 2), and the output names each page. This catches a deleted capture step or a screen size taken off a scenario. If the page was removed on purpose, choose **Retire** on the run page or on the References page: its image and history are kept, and it comes back by itself if a run captures it again. A run limited to some scenarios, tags or viewports only answers for those. A scenario that loses its tag is not noticed by a run filtered on that tag, so run the whole project regularly.

**Repeating what failed.** `--retry-failed 2` repeats scenario runs that failed or had a capture that never settled, up to two times, and **Retry failed** on the run page does the same by hand. Changed pages are never repeated, because a change that disappears the second time is a problem to look at. The earlier results stay on the run page but no longer count, and a pass on retry is named as such in the output, on the run and in the commit status.

**Outdated commits.** A run for another commit of the same branch cancels unfinished runs of the same project, environment and selection. The older run has no result (exit code 2). This never happens on the default branch or to runs without a commit, and can be turned off in the project settings (**Stop runs for outdated commits**). The server cannot tell which commit is newer: the run started last wins.

**Preview deployments.** `--base-url https://pr-12.preview.example.com` tests that address instead of the environment's own; references and settings stay those of `--env`. Its host has to be listed under **Projects → Settings → Hosts for previews** (`previewHosts`, such as `["*.preview.example.com"]`), because the run sends sign-in details and secret variables there. Never list a domain where others can create hosts. An environment that ignores certificate errors ignores them for its previews too.

Failures with a common cause are printed together, for example `12 scenario runs failed: 503 GET /api/session`.

The server decides the result over the whole run (`GET /api/runs/:id/verdict`), so use the `vr-ci.mjs` that matches your server version: against an older server without that route it exits 2.

A missing baseline counts as needing review, so a new capture fails the build until someone approves its reference. A GitHub Actions example:

```yaml
- run: node scripts/vr-ci.mjs --url ${{ vars.VR_URL }} --project Storefront --env staging
  env:
    VR_TOKEN: ${{ secrets.VR_CI_TOKEN }}
```

### After a deploy

Without a CI system, the script that deploys the site can start the run. On the project page, **Project actions → Run after a deploy** has everything for it: `vr-ci.mjs`, the certificate of this server if it made its own, a token for this project only (administrators), and the finished command:

```bash
export VR_TOKEN=...   # keep it out of the repository
node vr-ci.mjs --url https://192.168.1.20:8765 --project Shop --env dev --git --ca vr-certificate.pem
```

- `--git` records the commit, branch and, for GitHub, repository of the folder it runs in. It warns when tracked files have changes that are not in that commit. The run tests what is deployed, so deploy first. Branches other than the project's default branch keep references of their own.
- `--ca <file>` trusts the certificate in that file, for a server with a certificate from `npm run cert`. Without it such a server is refused at once, with what to do. After `npm run cert -- --force`, download the certificate again. A certificate set in `NODE_EXTRA_CA_CERTS` stays trusted.

### Branches

Each Git branch has its own references, so two pull requests can change the same page without affecting each other. Set the project's **Default branch** (Projects → Settings, `main` unless changed). Runs of that branch, and runs without a branch such as those started in the UI or by a schedule, use the project's main references.

A run of any other branch is compared with, in this order:

1. the reference approved on that branch, if there is one;
2. the default branch's reference as it was at the merge base, so work merged by others since does not show up;
3. the default branch's current reference, when the merge base is unknown. The run page says so.

`vr-ci.mjs` finds the merge base with `git`, which needs the full history:

```yaml
- uses: actions/checkout@v4
  with: { fetch-depth: 0 }
- run: node scripts/vr-ci.mjs --url ${{ vars.VR_URL }} --project Storefront --env staging
  env:
    VR_TOKEN: ${{ secrets.VR_CI_TOKEN }}
```

Promoting a capture from a branch run changes that branch's references only; the dialog names the branch. Retiring a page from a branch's run page also affects only that branch. The References page shows the default branch and has a **Branch** filter once other branches have references.

**After a merge**, the default branch's next run shows the change again, to be approved once more. Turn on **Carry approvals over after a merge** to accept it automatically when the image is identical, to the byte, to one approved on a branch in the last 90 days. The revision is marked `merge` and names the original reviewer. It does not check that the branch was really merged. An image the default branch had before is never brought back this way.

### The same change on many pages

When several captures in the review list changed in exactly the same way, such as a new header, the review page says so and **Select all** picks them for one decision. "Same" means the same pixels changed from and to the same colours; the position on the page may differ. A page that also changed elsewhere is not included and needs its own look. It covers the captures loaded in the list, and captures made before this feature have no such information.

### Ignoring part of a page

Open a capture and choose **More actions → Ignore part of this page**, then draw a box on the screenshot, type its position, or take over the change that was found. From the next run on, that area is not compared for this checkpoint at this screen size, on every branch. Existing results do not change, and each later capture shows what was left out. **Compare again** undoes it. Adding and removing areas is recorded in the audit log.

At most half of a screenshot can be ignored. The area stays where it was drawn: if the page above it grows, move it. For an element that moves or never stops changing, use a mask in the scenario, because the page must still settle before a screenshot counts.

### Results on commits

With `GITHUB_TOKEN` set on the server (a token that may write commit statuses on the repository) the result of each run appears on its commit as `visual/<project>/<environment>`. Set `PUBLIC_URL` so the status links to the run.

| Status | Meaning |
|---|---|
| pending | The run has not finished |
| success | Every capture passed, or every change was promoted to a reference by a reviewer |
| failure | Captures need review, or a scenario failed |
| error | No result: cancelled, partial or empty run, or an approved page was not captured |

Promoting the last open change turns the status green without a new run. In GitHub Actions the runner finds the repository, commit, branch and build link itself, and uses the branch's own commit for pull requests. In GitLab CI these are recorded on the run, but nothing is reported back. Elsewhere pass `--git`, or `--repository owner/name --commit <full sha> --branch <name> --build-url <url>`.

To free the CI job while the tests run, add `--no-wait` and make the status a **required check** in the branch protection rules: the job then always succeeds once the run has started. A status that cannot be sent is retried with growing pauses, and the reason is shown on the run page.

## Notifications

Set `NOTIFY_WEBHOOK_URL` and the server sends a message when:

| Event | Sent when |
|---|---|
| `run.needs_attention` | A scheduled run finished with failed scripts, uncaptured pages or changes to review. Cancelled and passed runs send nothing. `NOTIFY_RUNS=all` covers every run |
| `schedule.failed` | A schedule could not start its run. Sent once, and again only after the schedule has worked in between |
| `maintenance.failed` | An automatic backup or clean-up failed. Also sent once until it works again |

For Slack or Mattermost, create an incoming webhook there and set `NOTIFY_FORMAT=slack`. Other receivers get JSON with `id`, `event`, `createdAt`, `text`, and where they apply `url`, `project`, `environment`, `run` and `error`. Set `PUBLIC_URL` so messages link to the run. **Send a test message** is on the Access page.

With `NOTIFY_WEBHOOK_SECRET` set, `X-Visual-Signature` is `sha256=` and the HMAC-SHA256 of `<X-Visual-Timestamp>.<body>`. Compare it before trusting a message, and refuse old timestamps.

A message that is not accepted is retried for about nine hours. A message can arrive twice, with the same `id`, if the server stops right after sending it. Turning notifications on reports at most the last day of runs.

## Retention

Set `retentionDays` on a project (Projects → Settings). `npm run retention` previews what would be deleted; `npm run retention -- --apply` deletes it. Or use Access → Preview cleanup in the UI. Set `RETENTION_INTERVAL_HOURS` (for example `24`) to do it automatically; look at the preview first.

- Finished runs older than the period are deleted, with their captures.
- Runs that sourced a promoted reference are kept, so the reference history stays traceable.
- Images that nothing references are removed when they are over a day old.
- Reference revisions and audit events are never deleted.
- Pictures of steps, frames of unstable pages and HTML for diagnostics go after 14 days (project setting **Diagnostics**), whether or not clean-up is on.

## Updating the browser

The Docker image pins its base image by digest, and Chromium and the fonts by a dated Debian archive, so a rebuild renders exactly as before. That also means security updates arrive only when you move the pins, so do it regularly:

1. In the `Dockerfile`, set `DEBIAN_SNAPSHOT` to a recent date and update the digest in `NODE_IMAGE` (`docker buildx imagetools inspect node:22-bookworm-slim` prints the current one).
2. Rebuild, start, and run every project once against pages that have not changed.
3. In the Review page, captures from the new browser say so. Promote the ones that differ only in rendering.

## Export and import

Projects → **Export** downloads one JSON file with the settings, scripts, capture keys and current reference images. Projects → **Import** creates a new project from such a file, with the references attributed to the importer. Sign-in profiles and their passwords are never exported: re-create them after an import. Environment variable values are left out too, because they may be secrets: the export keeps the names with empty values, for you to fill in after the import. To copy the values as stored, download `/api/projects/<id>/export?includeEnv=true`. Scripts already present on disk are not overwritten, and a failed import leaves no partial files.

## Step debugging and groups

- **Debug steps** (scenario builder) loads the steps as they are now, including unsaved edits, into a live browser. Run the next step, run to the end, or skip a step. A failing step stops the sequence and keeps the cursor on it, so you can fix the step and retry. Nothing is written to the scenario. Network mocks apply to the debug session's later requests, and custom JavaScript steps run with `page`, `actions`, `env`, `viewport` and `log`; their `capture()` calls are listed but take no images.
- **Save steps as group** keeps a sequence of steps under a name in the project. **Insert group** copies it into any scenario. Inserted copies are independent of the group. A copied capture step whose key the scenario already uses is renamed on insert (`cart` becomes `cart-2`), and the editor says so. Linking a group whose keys clash shows a warning, because saving would fail.
- **Start with…** (in the menu of a scenario, and in **Add pages**) runs a step group before the scenario, in the same page, for example to close a cookie banner or choose a region. Cookies, storage, masks and network mocks carry over, and the scenario continues on the page the group leaves open. It works for hand-written scripts too, because the script file is not changed. A group may contain custom JavaScript but no captures. Later changes to the group apply to the next run, its time counts towards the scenario's time limit, and the recorder and debugger run it first. If it fails, the scenario fails and the error names the group.
- **Check selectors** in the debugger runs the remaining steps on the live page and, before each step, counts what its selectors match. It flags selectors that match nothing, and single-element selectors (click, type, assert, and so on) that match more than one element, where the first match is used. Steps inside a linked group are checked one by one and labelled with the group name and position.

## Monitoring

- `GET /api/live` answers while the process runs; `GET /api/health` also checks the database. Both need no token.
- `GET /api/metrics` gives the queue, results and durations of the last hour, commit-status errors, undelivered notifications, automatic backup and clean-up, and free disk space in the Prometheus format. It needs a token (role `viewer` is enough) once the server has any.

```yaml
# Prometheus: scrape, then alert
- job_name: visual
  metrics_path: /api/metrics
  authorization: { credentials_file: /etc/prometheus/visual-token }
  static_configs: [{ targets: ['visual.example.com:8765'] }]
---
- alert: VisualQueueStuck        # waiting for 15 minutes
  expr: visual_queue_oldest_seconds > 900
- alert: VisualBackupOld         # adjust to BACKUP_INTERVAL_HOURS
  expr: time() - visual_maintenance_last_success_timestamp_seconds{task="backup"} > 172800
- alert: VisualDiskLow
  expr: visual_disk_free_bytes / visual_disk_size_bytes < 0.1
- alert: VisualInfraFailures
  expr: visual_items_finished_last_hour{status="infra_failure"} > 5
```

## Backup and restore

Step by step instructions for an upgrade, going back, a restore, a full disk and a lost key are in [docs/RUNBOOK.md](docs/RUNBOOK.md).

`npm run backup -- <new-directory>` writes everything the app needs: every table as JSON with checksums, the artifact images, the scripts and a manifest. It refuses to overwrite an existing directory. It runs against any reachable PostgreSQL, so `pg_dump` is not required. Tables are read from one consistent snapshot and streamed row by row, so it can run while the app is up and memory use stays flat for large projects.

```bash
npm run backup -- ./backups/2026-12-17          # while the app is running
npm run restore -- ./backups/2026-12-17         # into an empty, migrated database; stop the app first

# Inside the Docker container (no dev dependencies needed):
docker compose exec app npm run backup -- /data/backups/2026-12-17
```

Restore checks each table's checksum and the schema version, and refuses to load into a database that already has projects. A backup made by an older version of the server restores into a newer one: columns and tables added since then take their defaults or start empty. A backup from a newer server is refused; upgrade first. The `appdata` volume and the database are backed up by the same command, so they stay consistent with each other. Backups contain sign-in passwords only in encrypted form; keep `SECRET_KEY` with them, or the passwords cannot be used after a restore.

### Automatic backups

Set `BACKUP_DIR` (in Docker, for example `/data/backups`). The server then writes `auto-<time>` folders every `BACKUP_INTERVAL_HOURS` and keeps the newest `BACKUP_KEEP`. Each is a complete copy, so allow for that many times the size of your images. Folders are readable by the server's user only, get their final name once complete, and other folders in `BACKUP_DIR` are never touched. The Access page shows the last success and the last error. Each backup is read back: every table against its checksum and row count, every image against its fingerprint. A damaged one counts as failed, is kept as `auto-<time>.damaged` (only the newest), and never pushes out a good one.

A backup on the same disk does not survive losing the disk. Set `BACKUP_COPY_DIR` to a folder on another disk or machine: it gets a copy of each backup, checked the same way. The folder has to exist, so that a disk that is not connected is noticed. In Docker, mount it into the `app` container, for example in `docker-compose.override.yml`:

```yaml
services:
  app:
    volumes:
      - /mnt/nas/visual-regression:/backup-copy   # must be writable for the container's user (node, id 1000)
```

`SECRET_KEY` is not in a backup; keep it elsewhere. Restore a backup now and then to be sure it works.

The older `pg_dump` route still works:


State is two things: PostgreSQL (metadata, reference history, audit) and the `appdata` volume (scripts and image objects). Back up both, from the same point in time.

```bash
# Backup
docker compose exec -T postgres pg_dump -U vr -Fc visual_regression > backup-$(date +%F).dump
docker run --rm -v visual-regression_appdata:/data -v "$PWD":/backup alpine \
  tar czf /backup/appdata-$(date +%F).tgz -C /data .

# Restore (stop the server first: docker compose stop app worker)
docker compose exec -T postgres pg_restore -U vr -d visual_regression --clean < backup-DATE.dump
docker run --rm -v visual-regression_appdata:/data -v "$PWD":/backup alpine \
  sh -c 'rm -rf /data/* && tar xzf /backup/appdata-DATE.tgz -C /data'
docker compose start app worker
```

Image objects are content-addressed. If metadata references an object that is missing from disk, reads fail loudly rather than returning a wrong image.

## Testing

```bash
npm test          # unit, PostgreSQL-backed, and end-to-end (needs Chrome; starts embedded PostgreSQL)
npm run typecheck
```

- `tests/compare.test.ts`, `tests/artifacts.test.ts`, `tests/stability.test.ts`: pixel accuracy, dimension handling, ignored regions, artifact integrity and atomicity, unstable classification, and threshold non-relaxation.
- `tests/references.test.ts`: selective and bulk promotion, all-or-nothing rejection, concurrent promotions of the same head, rollback history, and append-only enforcement.
- `tests/e2e.test.ts`: starts the real API process and demo site; checks first-run baselines, three consecutive zero-change repeats, the intentional visual change, per-viewport selective promotion, stale-review conflicts, cancellation with browser termination, script-failure classification, the recorder, the step debugger and the selector re-check.
- `tests/ui.test.ts`: drives the built web UI with Puppeteer: viewer sizing for first-run captures, `j`/`k`, `?`, promote with `p` and Enter, edit-script with `e` (Monaco loads on the Code tab), the dashboard's pending count, approving a change on a phone, and an accessibility and sideways-scroll check of every page at 390, 820 and 1440 px in both themes. It rebuilds `dist/client` first when the client source is newer.
- `tests/lifecycle.test.ts`: claims, leases, limits per project, recovery, repeated requests and the numbering of the log, with many of each at once.
- `tests/faults.test.ts`: a crashed browser, a script that hangs, a killed worker process, too much memory, a cut connection, a damaged reference and more, caused on purpose in real runs.
- `tests/warm.test.ts`, `tests/causes.test.ts`: browsers prepared in advance, the proxy for limited projects, the recorder's sandbox, and grouping failures by cause.
- `tests/protection.test.ts`: what a promotion is refused for, reviewers in conflict, resuming the live log, and every route with a token limited to another project.
- `tests/cron.test.ts`: cron parsing, time zones, and daylight-saving transitions.
- `tests/phase3.test.ts`: access control and token expiry, interval and cron schedules, retention, backup and restore (including from an older schema), export and import, the CI runner, HTTPS and certificate reload, the UI-prompt cache and daily cap, and the image-size backfill.
- `tests/oidc.test.ts`: single sign-on against a mock OpenID Connect provider: PKCE, state, nonce, signature, audience and expiry checks, role mapping, open-redirect protection, sign-out and session expiry.
- `tests/explain.test.ts`, `tests/explainUi.test.ts`, `tests/pageDiff.test.ts`, `tests/redact.test.ts`: what changed on a page and its severity, unstable elements, failure screenshots and timelines, removal of secrets, and how all of it looks in the browser.
- `tests/noise.test.ts`: limits per checkpoint, setting aside, and masking from a result.
- `tests/retry.test.ts`: repeating what failed without counting anything twice, and stopping outdated runs.
- `tests/startScript.test.ts`: step groups that run before a scenario.
- `tests/insights.test.ts`: what counts as flaky, time to a decision, components and coverage.
- `tests/isolation.test.ts`: scripts that crash, loop or exit, secrets kept from scripts, several workers on one queue, shutdown, and a database outage during a run.
- `tests/keycloak.test.ts`: sign-in, roles and refusal with a real Keycloak in a browser. Skipped unless `KEYCLOAK_ISSUER` is set; the file says how to start one.
- `tests/branches.test.ts`: baselines per branch, merge bases, carrying approvals over, and the CI runner in a Git repository.
- `tests/manage.test.ts`: deleting projects, renaming checkpoints with their references, and the roles both need.
- `tests/operations.test.ts`: commit statuses against a stand-in GitHub, automatic backups and clean-up, archiving, and security headers.
- `tests/sdkPackage.test.ts`: scripts import `@visual-regression/sdk` from any folder; old relative imports still load.

Release check, against a running server whose checkpoints all have approved references:

```bash
node scripts/repeatability.mjs --url http://127.0.0.1:8765 --project "Demo Shop" --env demo --runs 20
```

It exits 0 only if every run finishes with every capture `passed`. See [docs/VERIFICATION.md](docs/VERIFICATION.md) for the latest results.

`.github/workflows/ci.yml` runs type checks, lint, build, the dependency audit, all tests, and a start of the Docker image.

Not yet covered by automated tests: browser crash recovery.

## Troubleshooting

- **`script failed to load: Cannot find package ...`**: the scenario imports something that does not resolve from `SCRIPTS_DIR`. Import the SDK as `@visual-regression/sdk`; the server installs it into `SCRIPTS_DIR/node_modules` when it starts, so check that the directory is writable. Other npm packages are not available to scripts unless you install them in `SCRIPTS_DIR`.
- **`readiness timeout` or a waiting-for-selector error in run detail**: the page did not reach the expected state. Check the item's console and request diagnostics, then fix `waitFor`. Do not raise timeouts to hide a broken page.
- **`unstable`**: the page kept changing between frames. `stability.changingRegions` on the capture shows where. Mask the dynamic element, freeze its source, or wait for the real end state.
- **Tiny differences on every run**: usually font rendering or a different browser build. The Review page says when a reference was made with another browser version. Pin `BROWSER_KEY`, use the same Chrome everywhere, and avoid comparing across different OS font stacks.
- **Chrome fails to start in Docker**: `CHROMIUM_NO_SANDBOX=true` and `shm_size: 1gb` are already set in the image and Compose file.
- **A scenario failed and it is not clear why**: open **Diagnostics** next to it on the run page. It also lists what is different from the last time it worked.
- **Many scenarios failed at once**: **Failures by cause** on the run page shows what they share. Insights shows which causes come back.
- **`timed_out`**: the pictures and the last step show where it was. The time limit is in the project settings.
- **Runs stuck in `queued`**: open **Monitor**. Without a worker nothing starts: check `WORKER_ENABLED` and the server log. A project's limit for scenarios at the same time can also hold them back. Items of cancelled runs are never claimed.
- **409 on promotion**: a reference changed since the capture was compared. Re-run the scenario or review again; the response lists the stale captures.

## Layout

```
src/server/                 Fastify API, worker, capture engine, comparison, storage, services
src/server/db/migrations/   Append-only SQL migrations (applied at startup)
src/client/                 React UI: pages/, review/, projects/ and studio/, built from the shared components in ui/
sdk/                        Capture SDK (plain ESM, no runtime dependencies)
demo-site/                  Deterministic demo storefront (DEMO_VARIANT=2 introduces an intentional change)
examples/                   Example scenario and seed script
src/server/cli/             Command-line tools: backup, restore, retention, token, verify (npm run <tool>)
scripts/                    Build helpers, CLI launcher, CI runner (vr-ci.mjs), repeatability check, reliability-bench.mts, certificate tool
tests/                      Vitest suites
```
