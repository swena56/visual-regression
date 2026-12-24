# Roadmap: remaining work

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

- **No external alerting for schedules.** A failed start shows on the dashboard only. Each worker instance ticks its own scheduler; the database lock prevents double starts, so no leader election is needed.
- **No local user accounts or passwords.** People sign in through an OIDC provider or with a token. In open local mode (no tokens, no SSO), the reviewer name comes from an unauthenticated header.
- **No single logout.** Signing out ends the session here, not at the identity provider; group changes apply at the next sign-in.
- **No ACME client.** The server cannot obtain or renew certificates itself; use certbot or a reverse proxy.

## 3. Deferred by the brief (not started)

- **AI assistance** (brief Phase 5). Built: UI clean-up prompts from a capture screenshot (Review Queue, `u`). Remaining candidates: drafting a scenario from a URL, explaining a visual diff, proposing a selector fix. Any model call must run on the server, never in the browser, and must not send stored credentials.
- **Multi-browser and device matrix.** Only the pinned Chromium is used. The `browser_key` column exists for this, but there is no second browser.
- ~~**Dashboard depth.**~~ Trends, unreliable checkpoints and time to a decision are on the Insights tab of a project (2026-12-24).

## 4. Suggested order

1. Configure single sign-on against the team's identity provider and test one real sign-in (the code is checked against a mock provider only).
2. One live Claude call to confirm UI-prompt analysis end to end (VERIFICATION.md I-4).
3. The remaining section 2 items as they come up in use.
4. Section 3 only with an explicit decision from the owner.
