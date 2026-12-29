# Plan: from working tool to professional product

Written 2026-12-22 from a review of the working tree (uncommitted changes on top of `32ac430`).
[ROADMAP.md](ROADMAP.md) tracks gaps in shipped features; this plan covers what has to change before other teams can depend on the tool.

**Progress, 2026-12-23.** Stage 1 is done. The first part of Stage 2, script processes, automatic backups and clean-up, archiving, commit statuses and a CI workflow are built. Branch baselines (Stage 3) are built as described in [BRANCH-BASELINES.md](BRANCH-BASELINES.md). The sections below describe the starting point; the checkboxes are current.

**2026-12-24.** Changes and failures are now explained, and trends are measured. What follows for review, noise and CI is in [VISUAL-QUALITY-ROADMAP.md](VISUAL-QUALITY-ROADMAP.md).

**1.0.** The unchecked boxes below are not planned for 1.0. The reasons are in [ROADMAP.md](ROADMAP.md#not-in-10).

## Where it stands

The core is strong: distinct failure classes, strict stability checks, all-or-nothing promotion, append-only history, SSO, backup and restore. Typecheck and build pass, and so do all 151 tests.

Four things hold it back:

1. **A green result cannot always be trusted.** CI can pass without having checked everything.
2. **An editor effectively has server access**, because scripts run inside the server process.
3. **It does not know about Git.** There is one baseline per checkpoint, so parallel branches conflict.
4. **The project has no delivery process**: no remote, CI, lint, releases or license.

### Defects found

"Reproduced" means a probe showed it. "Read" means it is clear from the code but was not triggered.

| # | Defect | Evidence | Stage |
|---|---|---|---|
| D1 | `vr-ci.mjs` exits 0 when the run was **cancelled**, or took no captures at all | Fixed 2026-12-22 | 1 |
| D2 | `vr-ci.mjs` reads only the first 500 captures, so changes beyond that **pass CI** | Fixed 2026-12-22 | 1 |
| D3 | Starting a second worker takes over items the first is still running (`recoverOrphans(…, 0)` in `jobs/worker.ts`) | Fixed 2026-12-23 | 1 |
| D4 | Chromium is not pinned: the Dockerfile installs whatever Debian ships that day, while `BROWSER_KEY` stays the same. A rebuild can change rendering under existing references | Fixed 2026-12-23: pinned, recorded, and a difference is shown | 1 |
| D5 | The `locale` setting only changes a request header. With `de-DE`, the page still sees `en-US` and formats `1,234.5` | Fixed 2026-12-23 | 1 |
| D6 | A database error during the 500 ms cancel check is an unhandled rejection, which ends the whole server. An unhandled error in a scenario script does the same | Fixed 2026-12-23 | 1 |
| D7 | Comparison blocks the API: a 1440×8000 image stalled the event loop for 1.25 s (1-core machine) | Fixed 2026-12-23: runs in the script process | 1 |
| D8 | The raw mismatch count is computed but dropped; `masked_mismatch_pixels` stores a copy of `mismatch_pixels` | Fixed 2026-12-23 | 1 |
| D9 | Saving settings or a sign-in profile reads then writes without a lock, so simultaneous edits can be lost | Fixed 2026-12-23 | 1 |
| D10 | Any **viewer** can read project `env` values, directly or with `export?includeEnv=true`, though these may hold secrets | Fixed 2026-12-23 | 2 |
| D11 | Scripts share the server process, so they can read `SECRET_KEY` and `DATABASE_URL`. An endless loop freezes the API, and the timeout cannot stop it | Fixed 2026-12-23, except filesystem and network access | 2 |
| D12 | `npm audit --omit=dev`: 14 findings, 12 high (including sharp, zod, @fastify/static) | Fixed 2026-12-23: 0 findings | 2 |
| D13 | Projects and scenarios have no delete or archive route, and the database refuses to delete a project with history | Archiving added 2026-12-23, deleting projects 2026-12-24 | 4 |
| D14 | A recording did not include opening the page, so its checkpoints captured a **blank image** that passed forever once approved | Fixed 2026-12-22 | 1 |
| D15 | A capture on an empty tab or a browser error page counted as a normal result | Fixed 2026-12-22 | 1 |
| D16 | Setup mistakes showed only `validation_failed`, and addresses without `http://` were accepted | Fixed 2026-12-22 | 4 |
| D17 | Script revisions record the author from the `X-Reviewer` header (`routes/scenarios.ts`) instead of the signed-in user, so the name can be faked | Fixed 2026-12-23 | 2 |
| D18 | After a failed optional navigation, a capture of the browser's error page could still count as a result: the check used Puppeteer's address, which lags behind the page | Fixed 2026-12-23 | 1 |
| D19 | With the open-access check, a fresh Docker install refused to start, because Compose did not pass the published address | Fixed 2026-12-23 | 2 |

## Stage 0: Make the work safe

Small, and first, because the work exists only on one machine.

- [x] Ignore `.env.*` except `.env.example`, in both `.gitignore` and `.dockerignore`.
- [x] Line endings: `.gitattributes` already stores files as LF. Some working copies are still CRLF, which is harmless.
- [x] Commit the outstanding work in reviewable pieces (branch `stage-0-safe-work`).
- [ ] Push to the remote. `origin` exists, but the newest commits, the CI workflow among them, are only on this machine.
- [x] CI on every push: typecheck, lint, build, tests, image start, `npm audit` (`.github/workflows/ci.yml`). It has not run on GitHub yet, and blocking merges is a repository setting.
- [x] Add ESLint (`npm run lint`) with `no-floating-promises`, which targets the D6 class of bug. No warnings are allowed.
- [ ] Decide on Prettier. It would rewrite about 86 files in one commit.
- [x] Set a tested Node version: 22, as in the Dockerfile (`.nvmrc`, `engines`). On Node 26, Puppeteer's Chrome download unpacked incompletely.
- [x] Correct the README, which still listed SSO as not built.

**Done when** a fresh clone builds and passes in CI, and a failing check blocks merging.

## Stage 1: Results you can trust

The tool's whole value is that green means unchanged.

- [x] **Server-side verdict (D1, D2).** `GET /api/runs/:id/verdict` returns pass, fail, incomplete or pending with counts. The CI runner uses it and exits non-zero for anything cancelled, partial or empty.
- [x] `scripts/repeatability.mjs` uses the server's verdict over the whole run.
- [x] **Missing-checkpoint detection.** A run that does not capture an approved page of its scenarios is incomplete and names it. Pages removed on purpose can be retired. The dashboard and runs list show it. Still open: a run filtered by tag does not notice a scenario that lost the tag.
- [x] **Real browser pinning (D4).** Base image by digest, Chromium and fonts by a dated Debian archive. The exact version is recorded and a difference shown in review; updating is described in the README. `BROWSER_KEY` stays a name you choose, so an update does not discard every reference.
- [x] **Worker ownership (D3).** Recover only stale heartbeats, and require the matching `worker_id` when finishing an item.
- [x] **Failure containment (D6).** Stray script errors end only that scenario; a database outage during a run is tested.
- [x] **Comparison off the server's thread (D7).** It runs in the script process.
- [x] Fix locale emulation (D5), the raw mismatch count (D8) and settings concurrency (D9).
- [x] Validate all configuration at startup.

**Done when** every defect above has a regression test, two workers share a queue safely, and killing the database or a worker mid-run never gives a green result.

## Stage 2: Security

- [x] **Isolate scripts (D11).** Done: a separate process per item with no server secrets, a memory limit and a hard kill, also for custom code in the recorder. Since then also a sandbox, a processor limit and a list of allowed hosts ([EXECUTION.md](EXECUTION.md#isolation)).
- [ ] Turn the Chromium sandbox back on where the host allows it; the image disables it.
- [x] **Secret variables (D10).** Encrypted, write-only, redacted from logs; exporting values becomes admin-only.
- [ ] **Per-project roles.** Roles are server-wide today, so every user sees every project.
- [ ] Update vulnerable dependencies (D12): done, and CI fails on new high findings. Left: automate updates.
- [x] Content Security Policy and related headers. No sign-in rate limit: tokens are 256 random bits, so guessing is not a practical risk.
- [x] Make open mode explicit: refuse to start on a non-local address without authentication unless a flag allows it.
- [ ] Support `SECRET_KEY` rotation. Sign-in is tested against a real Keycloak in CI.
- [ ] Write a threat model, then get an outside review.

**Done when** a hostile script cannot read server secrets or stall the API, and there are no unexplained high-severity findings.

## Stage 3: Fit the development workflow

The largest product gap compared with commercial tools.

- [x] **Git context on runs**: repository, branch, commit, build URL.
- [x] **Branch baselines.** A branch falls back to its merge base's references; approvals stay on the branch. Carrying them over after a merge is a project setting, off by default.
- [ ] **Pull request checks**: done for GitHub as commit statuses with a review link; promoting the changes turns them green. Left: GitLab.
- [ ] **Published CLI** (`npx`) with JUnit and JSON output, replacing the copied script. Add a GitHub Action.
- [x] **Preview URLs**: override the base URL per run, limited to allowed hosts.
- [ ] **Notifications**: done as signed webhooks and for Slack, covering scheduled runs, failed schedules and failed backups. Left: email, and a choice per project.
- [x] Retry failed items only, and cancel runs replaced by a newer commit.

**Done when** two open pull requests can change the same page without affecting each other, from push to approval.

## Stage 4: Review experience

- [x] **Add pages**: paste a list of paths, choose viewports, and get one scenario per page plus a first run.
- [x] **Diffs for images of different sizes**: the shared part is compared, added or removed areas count as changed and are highlighted.
- [x] **Recognise moved content**: one inserted or removed section is found and only it is marked. Not covered: several separate insertions in one page, and content that moves without changing the image height (a page shorter than the screen, or a visible-area capture).
- [x] **Group identical changes**, so one header change across 80 captures is one decision. Different screen widths count as different changes.
- [x] **Ignore regions drawn on the image**, saved to the checkpoint, and thresholds per checkpoint.
- [x] **Flake handling**: unreliable checkpoints on the Insights page, and the element that causes it. A checkpoint can be set aside until a date, and stays visible.
- [ ] Assignment and comment threads.
- [x] **Archive and delete** for projects and scenarios (D13).
- [x] **Readability** ("hard to read ui" in `todo.md`): shared components and colours (`src/client/ui/`), one type scale with nothing below 12 px, a bundled font, and loading, empty and error states on every page. The Review page gives most of the window to the screenshots.
- [x] **Phone and tablet**: every page works from 390 px up, with 44 px touch targets. Editing code, recording, picking selectors and debugging need a larger screen. Left: pinch zoom and panning on a real phone; only an emulated one was tested.
- [ ] **Accessibility** to WCAG 2.2 AA. Automated checks (axe) pass on every page at three widths in both themes and run in the tests. Keyboard-only use is tested: focus in dialogs, resizing, tables, and single-key shortcuts that can be turned off. Left: a pass by a person using a screen reader.
- [x] Live updates by Server-Sent Events instead of polling, on the run page.
- [x] Split `ReviewPage.tsx` (now 549 lines, with `src/client/review/`) and `ScenarioStudio.tsx` (683, with `src/client/studio/`).
- [ ] Run the tool on its own UI.

**Done when** a new reviewer can clear a 100-capture run without help, and the main pages pass accessibility checks.

## Stage 5: Operations at scale

- [ ] Structured logs with request and run IDs. Request logging is off today.
- [x] Metrics (queue depth, run time, failure and unstable rates, disk use) with sample alerts, and separate liveness and readiness checks.
- [x] Separate API and worker services, on one machine. Workers on other machines need shared scripts and images.
- [ ] S3-compatible storage behind the existing artifact store.
- [ ] Automatic retention and backups: done (`BACKUP_DIR`, `RETENTION_INTERVAL_HOURS`). Left: a scheduled restore test.
- [x] Graceful shutdown within Docker's stop timeout: items are handed back.
- [ ] Load test with agreed targets (suggested: 10,000 captures a day, 4 workers, review list under 300 ms).
- [x] Runbooks for upgrade, rollback, a full disk and a lost key ([RUNBOOK.md](RUNBOOK.md)).

**Done when** the load target holds for a day, and someone else can restore the service from the runbook alone.

## Stage 6: Product and breadth

- [ ] Versioned releases, changelog, published images, a tested upgrade path, and a license.
- [ ] OpenAPI description generated from the existing Zod schemas, with a stable `/v1`.
- [ ] User documentation: getting started, writing stable tests, CI recipes, troubleshooting.
- [ ] Storybook import, which brings many captures for little setup.
- [ ] High-density screens, and Firefox if someone asks for it. WebKit is out of scope.
- [x] Trends: change rate, flake rate, time to review (Projects → Insights).
- [ ] Further AI features only after one live check of the existing one.

**Done when** a team that has never met the author can install, use and upgrade it.

## Order and relative size

Set for one trusted team (see Decisions). Stage numbers are kept as labels; work through them in this order.

| Order | Work | Size | Why here |
|---|---|---|---|
| 1 | Stage 0: safe work | S | Protects everything else |
| 2 | Stage 1: trusted results | M | Needed before using it as a CI gate |
| 3 | Stage 2, first part: D10, D12, explicit open mode, one real SSO sign-in | S | Cheap, and matters even in a trusted team |
| 4 | Stage 3: workflow, starting with the branch-baseline design | L | Daily use on pull requests |
| 5 | Stage 4: review experience | L | Faster reviews |
| 6 | Stage 2, script process: separate process, no server secrets, hard kill | M | Mainly reliability here: a bad script must not freeze or crash the server |
| 7 | Stage 5: logs, automatic backups and retention, runbooks | M | Keeps the service dependable |

**Deferred until the audience grows:** container isolation and network allowlists for scripts, per-project roles, outside security review, S3 storage, the 10,000-a-day load target, public documentation, license and the stable `/v1` API.

## Decisions

Made by the owner on 2026-12-22:

1. **Audience:** one trusted team.
2. **Baselines:** each Git branch has its own, falling back to its merge base.
3. **Safari/WebKit:** not needed. Stay on Puppeteer and Chromium.
