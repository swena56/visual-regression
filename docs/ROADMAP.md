# Roadmap: remaining work

**1.0 is done when one trusted team can depend on it.** That is what is built. The list below is left out on purpose, and nothing in it is needed for that goal. It takes precedence over the open items in [QUALITY-PLAN.md](QUALITY-PLAN.md) and [VISUAL-QUALITY-ROADMAP.md](VISUAL-QUALITY-ROADMAP.md).

## Not in 1.0

| Left out | Why | Pick it up when |
|---|---|---|
| Comment threads, owners, routing of messages | A small team talks elsewhere, and each capture has one comment | Reviews are divided between people |
| GitLab and other commit statuses | The team uses GitHub; `vr-ci.mjs` runs anywhere | The code moves |
| JUnit output and a published CLI | The run page explains a failure better than a test report | Another CI tool has to read results |
| Firefox, WebKit | One pinned browser is what makes runs repeatable | A fault is missed because it shows in one browser only |
| A container per script | Each script has a sandbox in the worker's container ([EXECUTION.md](EXECUTION.md#isolation)) | People you do not trust write scripts |
| Project limits for people who use single sign-on | Tokens can be limited; people may see every project | A second team joins |
| S3 storage | Images fit on one disk, and backups include them | They no longer do |
| A public, versioned API | Only the app and `vr-ci.mjs` use it | Others build on it |
| ACME, local passwords, single logout | A proxy or certbot, the identity provider and tokens cover these | One of them is refused |

Status as of 2026-12-18, evening (Phases 1–3 built, release checks and an upgrade rehearsal passed). Items are grouped by what blocks them, not by phase number.

## 1. Release checks: done

All three passed on 2026-12-18 against an image built from this tree. Results are in [VERIFICATION.md](VERIFICATION.md).

- **Backup and restore inside the container.** `npm run backup` / `restore` run inside the app container (the tools now compile into the image). Restore into an empty database was checked row for row.
- **Repeatability.** `scripts/repeatability.mjs` ran the demo scenario 20 times: zero visual changes, zero unstable captures.
- **CI against a passing project.** `vr-ci.mjs` exits 1 on a first run and 0 once the baselines are approved.

## 2. Known gaps in shipped features

Done on 2026-12-18:

- ~~Recorder selectors are never re-validated.~~ The debugger's **Check selectors** runs the steps and flags selectors that match nothing or, for single-element steps, more than one element.
- ~~Step group inserts can duplicate capture keys.~~ Copies rename clashing keys on insert; links that clash show a warning.
- ~~Export includes project environment variables.~~ Values are left out by default (names are kept); `?includeEnv=true` opts in.
- ~~Retention preview does not show a per-project breakdown.~~ It now lists runs per project with their date range.
- ~~Claude analysis has no cost controls.~~ Role check, per-capture cache, and a daily cap (`AI_DAILY_LIMIT`).
- ~~Schedules are fixed-interval only.~~ Schedules can follow a five-field cron expression in an IANA time zone, with daylight-saving handling.
- ~~HTTPS certificates are not reloaded after renewal.~~ The files are checked every `TLS_RELOAD_SECONDS` and on SIGHUP; a broken pair is refused and the current one kept.
- ~~Tokens never expire.~~ Tokens can be created with an expiry (API, Admin page, CLI); session cookies never outlive the token.
- ~~SDK import path is a fragile relative chain.~~ Scripts import `@visual-regression/sdk`, which the server installs into `SCRIPTS_DIR/node_modules`.
- ~~Selector check does not look inside linked groups.~~ Each step of a linked group has its selectors counted and is labelled with the group and position.
- ~~Restore requires an identical migration list.~~ Backups from an older server restore into a newer one; newer columns take their defaults.
- ~~Access control is token-only.~~ Single sign-on through any OpenID Connect provider (code flow with PKCE, signature and claim checks), roles mapped from a groups claim, sign-ins audited.
- ~~Backups load each table into memory.~~ Rows stream through a cursor from one database snapshot, one row per line; restore reads and inserts in batches.
- ~~Debugger skips some step types.~~ `mockResponse` now answers matching requests in the debug session, and `customJs` runs with `page`, `actions`, `env`, `viewport` and `log`. `capture()` calls are acknowledged without taking images.

Still open:

- ~~No external alerting for schedules.~~ A failed start is also sent to the notification webhook, if one is set (README, Notifications). Each worker instance ticks its own scheduler; the database lock prevents double starts, so no leader election is needed.
- **No local user accounts or passwords.** People sign in through an OIDC provider or with a token. In open local mode (no tokens, no SSO), the reviewer name comes from an unauthenticated header.
- **No single logout.** Signing out ends the session here, not at the identity provider; group changes apply at the next sign-in.
- **No ACME client.** The server cannot obtain or renew certificates itself; use certbot or a reverse proxy.

## 3. Deferred by the brief (not started)

- **AI assistance** (brief Phase 5). Built: UI clean-up prompts from a capture screenshot (Review Queue, `u`). Remaining candidates: drafting a scenario from a URL, explaining a visual diff, proposing a selector fix. Any model call must run on the server, never in the browser, and must not send stored credentials.
- **Several browsers.** Only the pinned Chromium is used. The `browser_key` column exists for this, but there is no second browser. Dark mode, language and pixel density per screen size are built (2026-12-28).
- ~~**Dashboard depth.**~~ Trends, unreliable checkpoints and time to a decision are on the Insights tab of a project (2026-12-24).

## 4. To check with real accounts

1. Configure single sign-on against the team's identity provider and test one real sign-in (the code is checked against a mock provider only).
2. One live Claude call to confirm UI-prompt analysis end to end (VERIFICATION.md I-4).
3. Pinch zoom in the Review page on a real phone.

## 5. Next phase

Done on 2026-12-24: the worker container as the standard, network limits for scripts, failures by cause, and a browser kept ready.

Done on 2026-12-28, so that real use can start: runs started by a deploy script, a table for one scenario with many rows, a grid for many new screenshots, and screen sizes in dark, in another language or at a higher density.

What follows, in this order:

1. **Use it for two weeks with real projects.** All numbers so far come from a test bench. Read again afterwards: how long the first scenario of a run takes to start and on what (Diagnostics, *Of preparing*), which checkpoints are unstable, and the failures by cause. Watch `visual_attempts_repeated_last_hour`, `visual_item_peak_memory_megabytes`, and whether "Failures by cause" names the right cause.
2. ~~**Name the causes in CI and in messages.**~~ Done: `causes` in the verdict, one line per cause in `vr-ci.mjs`, and the main one in the webhook.
3. **Network limits for the recorder and the step debugger**, with the same proxy.
4. **Several workers on several machines.** They need shared scripts and images first (S3 or a network folder).
