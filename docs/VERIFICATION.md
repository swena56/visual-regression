# Verification report and improvement list

## Second follow-up, 2026-12-18 (evening)

Closed since the first follow-up: **I-13** (certificate reload; ACME stays out of scope) and **I-15** (SDK by package name). The remaining roadmap gaps that needed no owner decision were also built: cron schedules with time zones, step-debugger support for mocks and custom code, the selector check inside linked groups, expiring tokens, single sign-on through any OpenID Connect provider, streamed backups, restore from an older schema, and the last schedule failure on the dashboard.

| Check | Result |
|---|---|
| Automated suite | `npm run typecheck`, `npm run build` and `npm test` pass: **151 tests in 14 files**. New: `cron.test.ts` (time zones, daylight-saving changes), `oidc.test.ts` (against a mock provider), `sdkPackage.test.ts`; certificate rotation, token expiry, cron routes, schedule failure status and restore-from-older-backup in `phase3.test.ts`; mock/custom-code debugging and group selector checks in `e2e.test.ts`. |
| Upgrade rehearsal | A separate Compose project (`-p vr-verify`, port 8799, own volumes) started on the image the live deployment runs (migrations up to 005), was seeded, baselined, given an interval schedule and an admin token, then rebuilt from this tree on the same volumes. Migrations 006–009 applied on start. The old token still signed in, the schedule kept its interval (time zone `UTC`), the seeded script with its old relative SDK import still ran, and `vr-ci.mjs` exited **0** (8 passed). |
| New features in the image | A builder-made scenario imported `@visual-regression/sdk` and ran; a cron schedule `0 6 * * mon-fri` in `Europe/Berlin` got its next run at 06:00 Berlin time on Monday; a 30-day token got its expiry. |
| Backup and restore in the image | `backup` wrote the tables one row per line; `restore` into a new empty database restored every row (40 captures, 8 reference revisions, 5 runs, 2 schedules, 3 tokens). |

The rehearsal project, its volumes and its image were removed afterwards. The live deployment on port 8765 was not touched.

Still open: **I-4** (one live Claude call; no credential on this machine) and one sign-in against the team's real identity provider (single sign-on is tested against a mock provider only).

## Follow-up check, 2026-12-18

All items from the 2026-12-17 list below are closed except I-4 (needs a live Claude credential), I-13 (certificate reload and ACME) and I-15 (SDK import path); I-13 and I-15 were closed in the second follow-up above. Details:

| Check | Result |
|---|---|
| Automated suite | `npm run typecheck`, `npm run build` and `npm test` pass: **131 tests in 11 files**, including the new UI browser tests. |
| Docker image | Built from this tree and started as a separate Compose project (`-p vr-verify`, port 8799, own volumes) so the running deployment was not touched. Healthy within 20 s. |
| CI on a first run | `vr-ci.mjs` exit **1**: 8 × `missing_reference`. |
| CI on an approved project | After promoting the 8 baselines through the API, `vr-ci.mjs` exit **0**: 8 × `passed`. |
| Repeatability | `scripts/repeatability.mjs --runs 20`: **20 of 20 runs identical**, 8 captures each, 0 changed pixels, 0 unstable. |
| Backup inside the container | `docker compose exec app npm run backup -- /data/backups/rc2` wrote all 14 tables (176 captures, 22 runs) and the objects. |
| Restore inside the container | Into a new empty database (`vr_restore`) and a fresh data directory: all rows restored (176 captures, 8 references, 22 runs), objects and the script file present. A second restore into the now non-empty database was refused. |

Problems found and fixed during this check:

- **Backup, restore, retention and token could not run in the Docker image.** They ran through `tsx`, a dev dependency, from `scripts/`, which the image did not contain. They now live in `src/server/cli/`, compile into `dist/`, and `scripts/run-cli.mjs` picks `tsx` in development or the compiled JavaScript in the image.
- **The CI runner's "details" link opened the dashboard.** It printed `#/runs/<id>`; the app's route is `#/runs?id=<id>`.
- **The demo site could not be reached from a container.** It now accepts `DEMO_HOST=0.0.0.0`.

Closed items from the list below:

- **I-1** `tests/ui.test.ts` drives the built UI with Puppeteer (viewer sizing, `j`/`k`, `?`, promote with `p` and Enter, `e` to the Code tab, dashboard count, no page errors).
- **I-2** The test database takes a free port from the OS, retries up to three times, and attaches PostgreSQL's own output to the error.
- **I-3** See the table above.
- **I-5** A promoted first-run capture says "This capture is the current reference (r1)"; the "historical result" and "no reference" messages are hidden for it.
- **I-6** The dashboard counts each checkpoint once, by its latest capture, and says "checkpoints".
- **I-7** Deleting an object deletes its thumbnails; retention also prunes thumbnails whose object is gone.
- **I-8** Claude analysis needs editor, reviewer or admin; results are cached per capture (migration `005_ui_prompt_cache.sql`); `AI_DAILY_LIMIT` (default 50 per rolling 24 hours) caps it; the dialog shows usage and has **Cancel** and **Analyze again**.
- **I-10** Test Runs already selected the newest run.
- **I-11** The sign-in profile form opens from **Add profile** (it stays open when a project has no profiles).
- **I-12** Monaco moved into its own lazily loaded chunk: the scenario studio chunk went from 3.4 MB to 133 kB, and the editor loads only when a code view opens. Only JavaScript language support is bundled.
- **I-14** Width and height are backfilled from the PNG header at server start, in the background.

Still open: **I-4** (one live Claude call), **I-13** (certificate reload, ACME), **I-15** (SDK import path through a package name).

---

## Original check, 2026-12-17

Checked on 2026-12-17 against the working tree (uncommitted changes on top of `32ac430`).

## How it was checked

- **Automated:** `npm run typecheck`, `npm run build`, and `npm test`. The full suite passed: 82 tests in 9 files. Two runs each had one database test fail with an opaque "Unknown Error" (see I-2). Both passed when re-run.
- **Live app:**
  - The built server (`node dist/server/index.js`) ran over HTTPS on port 8790, with a plain-HTTP redirect port, an embedded PostgreSQL and a certificate from `npm run cert`.
  - The demo shop ran in variant 1 on :4040 and variant 2 on :4041.
  - `examples/seed-demo.mjs` created the project.
  - Three runs were started through the API: a first run, an unchanged repeat, and variant 2.
  - The UI was driven with Puppeteer: keyboard shortcuts, dialogs, and every page. All screenshots were checked by eye.

## What works

| Area | Result |
|---|---|
| HTTPS | `/api/health` answers over TLS and sends `Strict-Transport-Security`. The redirect port answers `308` to the same path on HTTPS. Plain HTTP on the TLS port is refused. |
| Capture pipeline | The first run gives 8 × `missing_reference`. The unchanged repeat gives `passed` with 0 changed pixels everywhere a reference exists. Variant 2 gives `visual_change` on `product-list`: 0.081%, one region around the banner text. |
| Review Queue | Grouping, filters, thumbnails, side-by-side, slider and highlight modes, region outline, and the "historical result" warning all work. There were no console errors on any page. |
| Promotion | Six first references were promoted in one transaction. The variant-2 change was promoted to r2 with the typed comment. |
| Keyboard | `j`/`k`/`x`, `p` then Enter, `u`, `e`, `?`, `Ctrl+K` and `Esc` all work. |
| UI clean-up prompt | The quick prompt includes the context, changed regions and masks. **Analyze with Claude** is disabled, with an explanation, when the server has no credentials. |
| Edit script | `e` or **Edit script** opens the scenario studio for that capture's scenario. A hand-written script opens on the Code tab. |
| Dashboard, Projects, Test Runs, Reference Library, Access | All render and show the expected data. |

## Fixed during this check

1. **Viewer showed nothing for first-run captures.** Width and height were only stored when a comparison ran, so the fit maths used 1×1 and zoomed to 1600%. The server now reads the size from the PNG header for every capture (`src/server/jobs/executor.ts`). For older rows, the viewer measures the image instead.
2. **Shortcut keys typed themselves into dialogs.** `p` left a "p" in the promote comment, and `?` left a "?" in the shortcut search. Shortcuts that open a dialog now prevent the default key action.
3. **Hand-written scripts opened on the read-only Visual Builder tab.** They now open on the Code tab.
4. **Dashboard and Access pages had no padding** and sat against the sidebar.
5. **The demo-site comment** said variant 2 changes prices and adds a badge. It only changes the banner text.

## What needs to be improved

### High: before relying on it

- **I-1: No browser tests for the UI.** All five problems above passed the 82 tests and were only found by driving the UI. Next step: turn the Puppeteer driver into `tests/ui.test.ts`, run against the built client with the embedded database. Cover the review shortcuts, the promote dialog, the edit-script link, and the empty-size viewer case.
- **I-2: Intermittent database test failures on Windows.** `references.test.ts` and the backup round-trip each failed once with `Unknown Error: undefined` and passed on re-run. A likely cause is `tests/helpers/pg.ts`, which picks a random port (54000–58999) without checking that it is free, and swallows PostgreSQL errors with `onError: () => undefined`. Next step: log PostgreSQL errors, and retry on a port clash.
- **I-3: Release checks in ROADMAP section 1 are still open.** These are: Docker build and backup/restore inside the container, 20 consecutive identical runs (only 2 were done here), and `vr-ci.mjs` exiting 0 on an approved project. The Docker container running on :8765 was built two hours earlier and does not include this round of changes. Rebuild it with `docker compose up -d --build`.
- **I-4: Claude analysis has not run against the real API.** It is covered by a unit test with a stand-in client only. Next step: one live call with `ant auth login` and `AI_ASSIST=true`, then check the output on a real capture.

### Medium: correctness and clarity

- **I-5: Misleading text on a promoted first-run capture.** It shows "Reference: none yet", a "Historical result … made against r0" warning, and a "No reference has been established" banner, even though this capture *is* the current reference. It should say "This capture is the current reference (r1)" and hide the other two messages.
- **I-6: The dashboard counts the same checkpoint once per run.** "6 captures waiting for review" counted the `account-orders` desktop and `product-list` mobile captures from each run separately. Count pending checkpoints using each one's latest capture instead.
- **I-7: Retention ignores the thumbnail cache.** `data/thumbs/<width>/<sha>.webp` is never deleted, even after retention removes the original image. Delete matching thumbnails when an object is deleted, or prune thumbnails with no object.
- **I-8: Claude analysis has no cost controls.** Any editor can start it, with no per-day limit, no cancel button, and no progress beyond a message. Consider the reviewer role, a daily cap per server, and caching the result per capture so reopening the dialog does not bill again.
- ~~**I-9: The builder tab shows an empty form for hand-written scripts.**~~ Fixed: the builder tab now shows only the custom-code notice, with buttons to open the Code tab or start over.

### Low: polish

- **I-10:** Test Runs opens with an empty right pane. Select the newest run by default.
- **I-11:** The sign-in profile form on a project is always expanded. Put it behind an "Add profile" button.
- **I-12:** The scenario studio chunk is 3.4 MB, almost all Monaco, so its first open is slow on a slow connection. Load only the editor languages that are used (JavaScript, JSON).
- **I-13:** HTTPS: certificates are not reloaded after renewal (a restart is needed), and there is no ACME support. Browsers warn about the self-signed certificate from `npm run cert`. For shared use, put a reverse proxy with a real certificate in front.
- **I-14:** Older captures stored before this fix still have no width or height in the database. The viewer measures them, but API consumers see `null`. A one-off backfill script could read each PNG header.
- **I-15:** The demo scenario path in the seeded script is a long `../../..` chain to `sdk/index.js` when `SCRIPTS_DIR` is outside the repo. It works, but it is fragile if the folder moves. Consider resolving the SDK through a package name.

## Execution work, 2026-12-24

Measured with `scripts/reliability-bench.mts` on one machine (1 core, 3.9 GB), 1.0 (commit c89b7c1) against this version, one after the other with nothing else running.

| | 1.0 | Now |
|---|---|---|
| Result known while the database is away for 4 s | Lost; the scenario runs again after a minute | Saved |
| Same start request sent twice | 2 runs | 1 run |
| Cancelled run whose worker is gone | Reported as failed | Cancelled |
| Scenario over its time limit | `script_failure` | `timed_out` |
| Browser crashes once | Repeated, passes | Repeated, passes |
| Page with an endless JavaScript animation, 5 runs | 5 failures | 5 identical images |
| Page with an endless SVG animation, 5 runs | 5 unstable | 5 identical images |
| Static page, 5 runs | 5 identical images | 5 identical images |
| Kinds of evidence for a script that hangs | 2 | 8 |
| Kinds of evidence for a script that blocks its process | 0 | 3 |
| Time per short scenario, median of 8 | 3.64 s | 4.16 s (+14%) |
| Processor time per short scenario | 2.33 s | 2.59 s (+11%) |
| Peak memory of a scenario with its browser | 474 MB | 476 MB |

**How long people need to find the cause of a failure was not measured**; that takes people and real failures. The kinds of evidence are a stand-in. Five or eight runs show that something works, not how often it fails.

In Docker, with a separate worker container: the worker's container was killed in the middle of a scenario, and the scenario finished on its second attempt. A script inside found no secrets, no stored images and no writable folder. In the standard container the same script could read the server's secrets, as in 1.0.

**Upgrade and way back.** On a database made by 1.0 with an approved reference, only migration 022 was applied and no run, capture or reference changed. This version then promoted and rolled back that reference. 1.0 started on the migrated database, which already held a `timed_out` item, and promoted once more; this version worked with it again after that. 1.0's own tests for references, branches, CI, isolation and retries (49) also pass on the new schema.

## Isolation, network and speed, 2026-12-24

Same machine and method. "Before" is the execution work above, without this part.

| | Before | Now |
|---|---|---|
| Short scenario after a pause of 4 s, median of 8 | 3.49 s | 1.08 s |
| Short scenarios one right after the other, median of 8 | 4.07 s | 3.22 s |
| Processor time of each, after a pause | 2.32 s | 2.58 s |
| Peak memory during a scenario | 468 MB | 474 MB |
| Memory between scenarios, for up to 10 minutes | 0 | about 450 MB |

Checked in Docker with the standard Compose file (Debian host):

- A scenario script and a custom step of the step debugger looked for `SECRET_KEY` in every process they could see, and the step also through the browser. Neither found it.
- With an empty list of hosts, a script reached its own site, and neither another name of the server nor the database.
- With sandboxes forbidden, the worker did not start, the Monitor page said why, and the debugger refused. The server itself kept working.
- `docker-compose.single.yml` removed the worker container and ran a scenario in the server's.

Not checked: an Ubuntu host, where the setting in the runbook comes from the documentation.
