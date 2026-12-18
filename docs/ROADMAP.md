# Roadmap: remaining work

Status as of commit `9798d26` (Phases 1–3 built). Items are grouped by what blocks them, not by phase number.

## 1. Verify what has not been run yet (blocking for release)

These are built but not proven in this environment.

- **Docker image and Compose stack.** The Dockerfile and `docker-compose.yml` were written but never built or started, because no Docker daemon was reachable. Done when: `docker compose up --build` starts Postgres and the app, `/api/health` returns OK, and `npm run backup` / `restore` work inside the container.
- **Repeatability.** The brief requires the same scenario to pass 20 consecutive runs with zero changes on the demo site. Only three repeated runs have been checked. Done when a script runs the demo scenario 20 times and records zero visual changes and zero unstable captures.
- **Sign-in screen.** A screenshot was taken, but its layout was not checked by eye.
- **CI against a passing project.** `vr-ci.mjs` was checked against a first run (exit 1, missing baselines). It has not been checked against a run whose baselines are approved (expected exit 0).

## 2. Known gaps in shipped features

- **Recorder selectors.** Selectors are generated from the DOM at the moment of recording and checked for uniqueness on that page only. They are not re-validated later, and they can break when markup changes. Next step: a "re-check selectors" action that runs each click/type step and reports non-unique or missing matches.
- **Debugger skips some step types.** `mockResponse` and `customJs` are skipped with a message. Next step: run mocks as request interception inside the debug session.
- **Step group inserts can duplicate capture keys.** The copy is independent, but a key already used in the scenario fails validation only when saved. Next step: rename-on-insert, or a clear warning before insert.
- **Schedules are fixed-interval only.** No cron expressions, no time zones, no per-weekday rules. Each worker instance ticks its own scheduler; the database lock prevents double starts, but there is no leader election or metrics.
- **Backups load each table into memory.** Fine for the current size, not for very large projects. Next step: stream rows to files with a cursor.
- **Export includes project environment variables.** They are copied as stored. If any value is a secret, the export file contains it. Next step: mark variables as secret and exclude them.
- **Restore requires an identical migration list.** Upgrading the schema before restoring is not supported. Next step: a restore path that applies newer migrations.
- **Access control is token-only.** No user accounts, no SSO, no password login, no audit of who signed in. In open local mode, the reviewer name comes from an unauthenticated header. Next step: OIDC login mapped to roles, and per-user tokens with expiry.
- **Retention preview does not show per-project breakdown** beyond a sample of 20 runs.

## 3. Deferred by the brief (not started)

- **AI assistance** (brief Phase 5). Nothing is built. Candidates: drafting a scenario from a URL, explaining a visual diff, proposing a selector fix. Any model call must run on the server, never in the browser, and must not send stored credentials.
- **Multi-browser and device matrix.** Only the pinned Chromium is used. The `browser_key` column exists for this, but there is no second browser.
- **Dashboard depth.** Trends over time, flake rates per scenario, and time-to-review are not computed.

## 4. Suggested order

1. Section 1 in full (Docker, then 20-run repeatability). Nothing else should ship before these pass.
2. Recorder selector re-validation (section 2), because it protects reviewers from false failures.
3. OIDC and expiring tokens (section 2), before anyone outside the team uses the app.
4. The remaining section 2 items as they come up in use.
5. Section 3 only with an explicit decision from the owner.
