# Development phases

How this visual regression capture tool was built, phase by phase, what each phase settled, and what is left. It is for anyone who will change the code or decide what comes next.

Status as of 2026-12-25. What is left out of 1.0 on purpose is in [ROADMAP.md](ROADMAP.md#not-in-10); open boxes below that it names are not planned. The other documents go deeper:

| Document | Read it for |
|---|---|
| [README.md](../README.md) | Installing, configuring and using the tool; HTTP API |
| [QUALITY-PLAN.md](QUALITY-PLAN.md) | Defects D1 to D19 and the checklist behind phases 5 to 11 |
| [ROADMAP.md](ROADMAP.md) | Gaps in shipped features, as of 2026-12-18 |
| [KNOWN-LIMITS.md](KNOWN-LIMITS.md) | Deliberate choices and where they stop working |
| [VERIFICATION.md](VERIFICATION.md) | Release checks and their results |
| [BRANCH-BASELINES.md](BRANCH-BASELINES.md) | Design of references per Git branch |

**Contents:** [Overview](#overview) · [Principles](#principles) · [Architecture](#architecture) · Phases [1](#phase-1-capture-foundation), [2](#phase-2-authoring), [3](#phase-3-team-use-and-operations), [4](#phase-4-verification-and-hardening), [5](#phase-5-delivery-safety), [6](#phase-6-results-you-can-trust), [7](#phase-7-security-and-isolation), [8](#phase-8-git-workflow), [9](#phase-9-review-experience), [10](#phase-10-operations-at-scale), [11](#phase-11-product-and-breadth) · [What to do next](#what-to-do-next) · [Schema history](#schema-history) · [Testing](#testing) · [Working on the code](#working-on-the-code)

## Overview

The tool opens web pages in a pinned Chromium, takes repeatable screenshots, compares them with approved references, and lets a reviewer accept or reject each change.

| Phase | Goal | Label used elsewhere | Status |
|---|---|---|---|
| 1. Capture foundation | Capture, compare, review and promote | Phase 1 | Done |
| 2. Authoring | Write scenarios without hand-coding everything | Phase 2 | Done |
| 3. Team use and operations | Roles, schedules, CI, backups | Phase 3 | Done |
| 4. Verification and hardening | Prove it in a real deployment and close the gaps | Roadmap sections 1 and 2 | Done, except one live Claude call |
| 5. Delivery safety | Lint, CI, committed work | Stage 0 | Mostly done; CI has not run on GitHub yet |
| 6. Results you can trust | Green always means unchanged | Stage 1 | Done |
| 7. Security and isolation | Scripts cannot reach server secrets or stall the server | Stage 2 | Partly done |
| 8. Git workflow | Parallel pull requests do not conflict | Stage 3 | Partly done |
| 9. Review experience | Fast, readable, accessible review | Stage 4 | Mostly done |
| 10. Operations at scale | Dependable, observable service | Stage 5 | Partly done |
| 11. Product and breadth | Others can adopt it | Stage 6 | Not started; most of it is deferred |

**About the numbering.** Phases 1 to 3 come from the original product brief, which is not in this repository. Later work was planned as Stages 0 to 6 in the quality plan. This document numbers everything in one sequence. The roadmap also mentions "brief Phase 5" (AI assistance), which is *not* phase 5 here; see [phase 11](#phase-11-product-and-breadth).

Phases 5 to 10 overlapped: one commit (`16887ef`) contains parts of phases 5 to 10. They are grouped here by goal, not by date.

### Timeline

| Commit date | Commits | What landed |
|---|---|---|
| 2026-12-17 | `8c5a855` | Phase 1 |
| 2026-12-17 | `1210024`, `1ade831` | Phase 2: editor, builder, sign-in profiles, recorder |
| 2026-12-17 | `9798d26`, `32ac430` | Rest of phase 2, phase 3, first roadmap |
| 2026-12-22 | `2ae1c87` to `c4975b1` | Phase 4 (built 17 and 18 December, committed later) |
| 2026-12-22 | `6b1c591` to `a3d4307` | Phase 5, and the first crash fix of phase 6 |
| 2026-12-22 and 23 | `ab24f59`, `1f03698`, `3b6b1e3` | Phase 6: server-side verdict, safe setup, missing pages |
| 2026-12-23 | `b630f7d`, `b7d4aa2`, `62ff427` | Phase 9: add pages, comparing different sizes |
| 2026-12-23 | `16887ef` | Phases 5 to 10: CI, trust, isolation, branches, grouping, operations |
| 2026-12-23 | `667730e`, `164a6c6`, `3aee336` | Phase 9: keyboard use, interface overhaul, phone support |
| 2026-12-24 | branch `quality-pass` | Phase 9: deleting projects, renaming checkpoints, settings, error handling. Phase 7: access-control fixes. Phase 6: run outcomes |

## Principles

Every phase kept to these rules. A change that breaks one needs a decision, not just a patch.

1. **Never pass by accident.** Unknown, partial, empty and cancelled all count against a run.
2. **Never relax a threshold automatically.** A page that does not settle is `unstable`, not "close enough".
3. **Keep kinds of failure apart.** A changed page, a broken script and a crashed browser are different results.
4. **Never rewrite history.** Promotion, rollback and merge each append a revision, and a database trigger enforces it. Deleting a whole project is the only exception.
5. **All or nothing.** A promotion with one stale capture writes nothing.
6. **Identity is an ID, not a name.** Renames keep references attached.
7. **PostgreSQL is the only service dependency.** It also holds the queue.
8. **Say what is not covered.** Limits are written down next to the feature.

## Architecture

```mermaid
flowchart LR
  UI["React client<br/>src/client"] -->|HTTP, polling| API["Fastify API<br/>src/server/routes"]
  CI["vr-ci.mjs"] -->|HTTP| API
  API --> DB[("PostgreSQL<br/>data and queue")]
  API --> Store[("Artifact store<br/>DATA_DIR/objects")]
  Worker["Worker<br/>src/server/jobs"] -->|claims items| DB
  Worker --> Store
  Worker -->|"job, references, credentials"| Host["Script process<br/>one per item"]
  Host -->|"frames, comparison"| Worker
  Host --> Chrome["Chromium"]
  API --> Rec["Recorder sessions<br/>src/server/recorder"]
```

Without Docker, the API and the worker share one process by default; the Compose file runs them apart. `WORKER_ENABLED=false` makes a server API-only, and `npm run worker` starts a worker without the API. States, leases, the sandbox and the reasons behind them are in [EXECUTION.md](EXECUTION.md).

| Layer | Choice | Reason |
|---|---|---|
| Runtime | Node.js 22, TypeScript, ES modules | Same language for server, client and scenarios |
| API | Fastify, Zod | Input is validated at the edge |
| Data and queue | PostgreSQL, `FOR UPDATE SKIP LOCKED` | No Redis to run; claiming work is transactional |
| Browser | Puppeteer, Chromium only | Safari was ruled out by the owner |
| Images | Sharp, Pixelmatch | Exact pixel comparison |
| Image storage | Files named by SHA-256 | Deduplication and integrity checks |
| Client | React 19, Vite, Tailwind 4, Monaco | Monaco loads only when a code view opens |
| Tests | Vitest, embedded PostgreSQL, real Chrome, axe | Few mocks |

### Life of a capture

1. **Queue.** A run becomes one item per scenario and viewport.
2. **Claim.** A worker takes an item and sends a heartbeat every 5 seconds. If it goes silent, another worker recovers the item.
3. **Isolate.** The scenario runs in its own process with its own browser.
4. **Set up.** Viewport, time zone, locale and reduced motion are fixed. Random numbers and the clock are too, if the project sets them.
5. **Get ready.** Wait for the document, fonts, lazy images and the listed selectors.
6. **Stabilise.** Turn off animations, paint masks, then take frames (3 by default) until consecutive ones match, within a limited number of attempts.
7. **Choose a reference.** By branch, then merge base, then the default branch.
8. **Compare.** Count changed pixels, find changed regions, and store the exact settings used.
9. **Explain.** Record the page's elements, and for a change, compare them with the reference's page. This never affects the result.
10. **Save.** Each checkpoint is stored before the next starts, so a crash loses little.
11. **Judge.** The server computes one verdict for the whole run.

| Level | Possible results |
|---|---|
| Capture | `passed`, `visual_change`, `missing_reference`, `unstable` |
| Scenario run | `done`, `script_failure`, `infra_failure`, `cancelled` |
| Verdict | `pass`, `fail`, `incomplete`, `pending` |

---

## Phase 1: Capture foundation

**Goal.** One reliable loop: capture a page, compare it, review the difference, promote it to a reference.

**Built**

- Projects, environments, viewports, and scenarios backed by script files.
- The capture SDK: `defineScenario`, named checkpoints, masks, element and full-page captures.
- The deterministic capture pipeline and stability checks described above.
- Pixel comparison with tolerance, anti-aliasing option, ignored regions and changed-region boxes.
- Content-addressed image store with atomic writes and checks on read.
- Queue with priorities, concurrency, cancellation, timeouts and recovery of abandoned items.
- Transactional promotion, rollback, revision history and audit log.
- First review interface, a demo shop with an intentional change, and the Docker setup.

**Decisions**

| Decision | Consequence |
|---|---|
| Any changed pixel is a change (`maxMismatchPct` is 0) | Strict by default; pages must be made deterministic |
| Queue in PostgreSQL | One dependency; revisit if workers move to separate machines |
| References keyed by checkpoint, viewport and browser | Phase 8 could add the branch without rewriting data |
| Retry only when an attempt produced no captures | A retry never hides a visual result |

**Key code:** `capture/engine.ts`, `capture/stability.ts`, `compare/compare.ts`, `jobs/worker.ts`, `services/references.ts`, `storage/artifacts.ts` (all in `src/server/`).

**Done when** repeated runs of an unchanged page show zero changed pixels, and an intentional change is found, reviewed and promoted. Covered by `tests/e2e.test.ts`.

## Phase 2: Authoring

**Goal.** Someone who does not write Puppeteer code can create and repair a scenario.

**Built**

- Monaco editor with autocomplete for Puppeteer, the SDK and project variables.
- Visual builder with drag-and-drop steps that compile to a normal ES module.
- Interactive recorder: live view, recorded actions, and selector candidates with match counts.
- Step debugger: run, skip or retry steps on a live page.
- Reusable step groups.
- Sign-in profiles with encrypted passwords.
- Script revision history. Restoring appends a revision.
- Network mocks and masks for a whole scenario.

**Decisions**

| Decision | Consequence |
|---|---|
| The script file is the source of truth and carries its own step model and a hash | A hand edit is detected; the builder turns read-only instead of discarding it |
| Recorder sessions live in memory | Simple, but a restart ends them |
| Recorder navigation stays on the environment's origin | It cannot be used to browse elsewhere |

**Key code:** `shared/steps.ts`, `server/scripts/builder.ts`, `server/recorder/`, `client/studio/` (in `src/`).

**Done when** a scenario can be recorded, tested, saved and run without writing code. Covered by `tests/builder.test.ts` and `tests/e2e.test.ts`.

## Phase 3: Team use and operations

**Goal.** Several people and a CI system can share one server.

**Built**

- API tokens, stored as hashes, with the roles `viewer`, `editor`, `reviewer` and `admin`.
- Dashboard with project status and recent runs.
- Schedules at a fixed interval.
- CI runner `scripts/vr-ci.mjs`, with exit codes 0, 1 and 2.
- Retention with a preview. Runs that produced a reference are always kept.
- Backup and restore with checksums; project export and import.

**Decisions**

| Decision | Consequence |
|---|---|
| Open mode until the first token exists | Easy start, but unsafe on a network. Phase 7 made the server refuse this |
| Backups as JSON plus files | No `pg_dump` needed; restore requires an empty database |
| Deleting a run never touches reference history | Origin IDs are plain values, not foreign keys |

**Done when** a CI job can gate a build, and a backup restores into an empty server. Covered by `tests/phase3.test.ts`.

## Phase 4: Verification and hardening

**Goal.** Use the finished product as a user would, then fix what the tests had missed.

**Found.** All 82 tests passed, yet driving the real interface showed five visible problems. For example, first-run captures did not display, and shortcut keys typed themselves into dialogs. That led to browser tests for the interface (`tests/ui.test.ts`).

**Built**

- Single sign-on with any OpenID Connect provider.
- Expiring tokens.
- Cron schedules with time zones and daylight-saving handling.
- HTTPS in the server, with certificates reloaded after renewal.
- Session sign-in from a pasted cURL command.
- The SDK as a package, `@visual-regression/sdk`.
- Command-line tools that run inside the Docker image.
- Streamed backups, and restore from older versions.
- Interface clean-up prompts, optionally analysed by Claude, with a daily limit and cached results.
- Reworked review workspace, scenario studio and command palette.

**Release checks passed on 2026-12-18**

| Check | Result |
|---|---|
| Repeatability | 20 of 20 runs identical, 8 captures each |
| CI exit codes | 1 on a first run, 0 after approval |
| Backup and restore in Docker | All rows and files restored |
| Upgrade rehearsal | Old data, token, schedule and script kept working |

**Repeated on 2026-12-24** with an image built from the working tree: it took over a database made by the image of 2026-12-19, applied migrations 010 to 015, kept the references, runs and token, and a CI run passed with no differences.

**Left**

- [ ] One live Claude call. Only a stand-in client has been tested.
- [ ] One sign-in against the team's own identity provider.

## Phase 5: Delivery safety

**Goal.** The work cannot be lost, and a broken change is caught before it is merged.

**Built**

- Outstanding work committed in reviewable pieces.
- ESLint with no warnings allowed. `no-floating-promises` targets the bug that could crash the server.
- Node.js 22 set as the supported version (`.nvmrc`, `engines`).
- CI workflow with four jobs: checks, tests, sign-in against a real Keycloak, and starting the Docker image.

**Left**

- [ ] Push. `main` is 17 commits ahead of `origin/main` (2026-12-25).
- [ ] Require the checks before merging (a repository setting).
- [ ] Decide whether to use Prettier.

**Done when** a fresh clone passes in CI and a failing check blocks merging.

## Phase 6: Results you can trust

**Goal.** Green means everything was checked and nothing changed. A review of the code found several ways this was untrue.

| Problem | Fix |
|---|---|
| CI passed for cancelled or empty runs, and missed changes after the first 500 captures (D1, D2) | The server decides over the whole run: `GET /api/runs/:id/verdict` |
| A deleted capture step went unnoticed | An approved page that was not captured makes the run `incomplete`. Pages removed on purpose are retired |
| A second worker took over running items (D3) | Only stale items are recovered, and only the owner may finish an item |
| Rebuilding the image could change the browser (D4) | Base image, Chromium and fonts are pinned; the browser version is recorded per capture |
| A database outage or stray script error stopped the server (D6) | Errors are contained and tested |
| Large comparisons blocked the API (D7) | Comparison moved to the script process |
| Blank or browser-error pages could be approved (D14, D15, D18) | Such captures fail the script |
| Wrong locale, lost raw counts, lost settings edits (D5, D8, D9) | Fixed |

**On branch `quality-pass`.** The dashboard, the runs list and the run page show one outcome per run, decided by the server. Before, a finished run showed a green “completed” whatever it had found, and the dashboard's problem count left out failed scripts.

**Decision.** The verdict is written so that any status it does not know fails the run. A status added later cannot pass by default.

**Left**

- [ ] Notice when a scenario loses the tag that a filtered run depends on.

**Done when** each defect has a regression test, two workers share a queue safely, and killing the database or a worker never gives a green result. Covered by `tests/ciVerdict.test.ts`, `tests/isolation.test.ts` and `tests/worker.test.ts`.

## Phase 7: Security and isolation

**Goal.** A bad script cannot read the server's secrets or freeze the server.

**Built**

- One process per scenario run, with no server secrets, a memory limit and a hard kill (D11). Custom code in the recorder runs the same way.
- Secret variables: encrypted, write-only, removed from logs, never exported (D10).
- The server refuses to start without sign-in on an address others can reach.
- Content Security Policy and related headers.
- Vulnerable dependencies updated; CI fails on new high-severity findings (D12).
- Script revisions record the signed-in user, not a header (D17).

**On branch `quality-pass`.** Access checks now use the matched route instead of the address as typed. Before, an address such as `/%61pi/...` reached an API route without passing the check. Covered by `tests/manage.test.ts`. **Deploy this before relying on sign-in.**

On the same branch, the first token has to be an admin token. The form used to offer “editor”, which locked everyone out of managing access.

**Limit.** Where the script sandbox is off or not available, scripts can read files with the server's user account. See [EXECUTION.md](EXECUTION.md#isolation).

**Left**

- [ ] Turn the Chromium sandbox back on where the host allows it.
- [ ] Automate dependency updates.
- [ ] Support rotating `SECRET_KEY`.
- [ ] Write a threat model.
- [x] A sandbox and network limits for scripts, and tokens limited to projects.
- [ ] *Deferred:* a container per script, project limits for people who use single sign-on, outside review.

**Done when** a hostile script cannot read server secrets or stall the API, and no high-severity finding is unexplained.

## Phase 8: Git workflow

**Goal.** Two open pull requests can change the same page without affecting each other.

**Built**

- Runs record repository, commit, branch and build link.
- References per branch. A branch run is compared with the first of these that exists:
  1. the reference approved on that branch;
  2. the default branch's reference as it was at the merge base;
  3. the default branch's current reference, and the run page says so.
- Optional carry-over: an approval made on a branch is accepted on the default branch if the image is identical to the byte and was approved in the last 90 days. Off by default.
- GitHub commit statuses that turn green once every change is promoted.

**Decision.** The server has no copy of the repository, so the CI runner sends the merge base and earlier commits. CI must fetch full history (`fetch-depth: 0`).

**Left**

- [x] Base address per run, for preview deployments, limited to allowed hosts (`previewHosts`).
- [ ] Notifications by email, and settings per project. Signed webhooks and Slack are built: scheduled runs that need attention, schedules that cannot start, failed backups and clean-ups.
- [ ] CI runner as an `npx` package with JUnit and JSON output, plus a GitHub Action.
- [x] Retry only failed items, and cancel runs replaced by a newer commit.
- [ ] GitLab statuses.

**Done when** the goal holds from push to approval. Covered by `tests/branches.test.ts` and `tests/operations.test.ts`.

## Phase 9: Review experience

**Goal.** A new reviewer can clear a run of 100 captures without help.

**Built**

- **Add pages:** paste a list of paths and get scenarios plus a first run.
- **Different sizes:** images are lined up and compared instead of reported as 100% changed. If one section was inserted or removed, only that section is marked.
- **Same change on many pages** can be selected and decided once.
- **Image-first review page:** screenshots take 83% of the window, up from 59%.
- **Phone and tablet:** every page works from 390 px wide. Code editing, recording, picking selectors and debugging need a larger screen.
- **Accessibility:** keyboard-only use, and automated axe checks at three widths in both themes.
- **Archiving** projects and scenarios.
- `ReviewPage.tsx` and `ScenarioStudio.tsx` split into smaller modules.

**On branch `quality-pass`**

- Deleting a project, by an admin who types its name. The audit log keeps a record.
- Deleting a single scenario, under the same rules.
- Ignoring part of a page: a reviewer draws a box on a capture. It counts from the next run on and covers at most half of the screenshot.
- Renaming a checkpoint while keeping its references, history and captures.
- Screen sizes, time zone, locale, steadiness and time limit in the project settings. They needed the API before.
- A page that fails to load, a lost sign-in and an unreachable server are explained. A failed page used to leave the window blank.
- On a phone, a capture opens at its top or first change, and the minimap no longer covers it.
- The dashboard's review button opens the run that has something to review.
- For screen readers: each capture in the list is a named button, the tab title names what is open, and moving through steps or finishing a run is announced. The main pages were gone through with the Orca screen reader on demo data; nobody who relies on one has tried it yet. A review by touch was checked on an emulated phone.

Deleting and renaming use migration 015, `services/projects.ts`, `services/checkpoints.ts` and `tests/manage.test.ts`.

**Left**

- [x] Set thresholds per checkpoint.
- [x] Flake rate per checkpoint, and visible quarantine (setting a checkpoint aside).
- [ ] Assignment and comment threads.
- [x] Live updates instead of polling, on the run page.
- [ ] Test with a screen reader, and with touch on a real phone.
- [ ] Run the tool on its own interface.

**Done when** the goal is confirmed with a real new reviewer and the main pages pass accessibility checks.

## Phase 10: Operations at scale

**Goal.** The service stays dependable, and someone else can run it.

**Built**

- Automatic backups and clean-up, with their last success and error shown.
- Prometheus metrics with sample alerts; separate liveness and health checks.
- Graceful shutdown: unfinished items go back to the queue.
- All configuration checked at startup, with every problem listed at once.

**Left**

- [ ] Structured logs with request and run IDs.
- [ ] Scheduled restore test. Automatic backups are read back after writing, which is not a restore.
- [x] Runbooks: upgrade, rollback, full disk, lost key ([RUNBOOK.md](RUNBOOK.md)).
- [x] Separate API and worker services, on one machine. Workers on other machines need shared scripts and images.
- [ ] *Deferred:* S3-compatible storage, and a load test (suggested target: 10,000 captures a day).

**Done when** someone else can restore the service from the runbook alone and the agreed load target holds for a day.

## Phase 11: Product and breadth

**Goal.** A team that has never met the author can install, use and upgrade it. Most of this waits until the audience grows beyond one team.

- [ ] Versioned releases, changelog, published images, tested upgrades. Useful even for one team.
- [ ] License, OpenAPI description, stable `/v1` API, public documentation.
- [ ] Storybook import.
- [ ] High-density screens, and Firefox if someone asks. WebKit is out of scope.
- [x] Trends: change rate, flake rate, time to review.
- [ ] AI assistance: draft a scenario from an address, explain a difference, suggest a selector fix. Calls must run on the server and never include stored credentials.

---

## What to do next

Recommended order for one trusted team. Sizes are relative: S, M, L.

| # | Work | Phase | Size | Why now |
|---|---|---|---|---|
| 1 | Commit, push, watch CI run, require its checks | 5 | S | The work exists only on this machine |
| 2 | One real sign-in and one live Claude call | 4 | S | The last untested connections |
| 3 | Use it for two weeks with real projects | all | S | All numbers so far come from a test bench |

After that, [ROADMAP.md](ROADMAP.md#5-next-phase) has the order.

**Owner decisions so far (2026-12-22):** one trusted team; references per Git branch; no Safari.

**Open decisions:** Prettier or not; whether to turn on carry-over (the design recommends yes); which identity provider to test with.

## Schema history

Migrations are in `src/server/db/migrations/`, are only ever added, and run at startup.

| Migration | Phase | Adds |
|---|---|---|
| `001_init` | 1 | Projects, scenarios, runs, captures, references, artifacts, audit log |
| `002_script_revisions` | 2 | Script history |
| `003_phase3` | 3 | API tokens, schedules |
| `004_mask_regions` | 4 | Painted mask areas per capture |
| `005_ui_prompt_cache` | 4 | Saved Claude analyses |
| `006_schedule_cron` | 4 | Cron expression and time zone |
| `007_token_expiry` | 4 | Token expiry |
| `008_user_sessions` | 4 | Single sign-on sessions |
| `009_schedule_status` | 4 | Last schedule error |
| `010_retired_references` | 6 | Retired references, viewports a run was limited to |
| `011_run_trust` | 6 | Raw mismatch count, browser version |
| `012_git_and_maintenance` | 8, 9, 10 | Git details, commit statuses, maintenance log, archiving |
| `013_branch_baselines` | 8 | Branch on references, merge base on runs |
| `014_change_signature` | 9 | Identity of a change, for grouping |
| `015_delete_projects` | 9 | Project deletion, supporting indexes |
| `016_notifications` | 8 | Queue of webhook messages, and what has been reported |
| `017_ignored_areas` | 9 | Areas reviewers excluded from comparison |
| `018_explanations` | 9 | The page behind a capture, what changed and its severity, failure screenshots, time of a decision |

## Testing

| Area | Test files (`tests/*.test.ts`) |
|---|---|
| Capture and comparison | `compare`, `stability`, `artifacts`, `e2e` |
| References and branches | `references`, `branches`, `manage` |
| Authoring | `builder`, `sdkPackage`, `curl`, `projectSetup` |
| Trust and isolation | `ciVerdict`, `isolation`, `worker`, `config`, `settings` |
| Access and secrets | `oidc`, `keycloak`, `secrets`, `phase3` |
| Operations | `operations`, `cron`, `phase3` |
| Explaining and measuring | `pageDiff`, `redact`, `explain`, `insights` |
| Interface | `ui`, `explainUi`, `uiPrompt` |

**Last check, 2026-12-24, on Node 22:** type checks and lint pass, and so do all 293 tests that ran. The two Keycloak tests need a running Keycloak; they passed separately the same day against version 26.8.4. `npm audit` reports no vulnerabilities in what is shipped.

**Not covered:** recovery from a browser crash, a live Claude call, and load.

## Working on the code

Setup is in the README under [Local development](../README.md#local-development). Before committing:

```bash
npm run typecheck
npm run lint
npm run build
npm test                               # everything; slow, because files run one at a time
npx vitest run tests/compare.test.ts   # one file
```

Before a release, also run `scripts/repeatability.mjs` against a server whose references are all approved.

**Common changes**

| To add | Do this |
|---|---|
| A step type | Add it to the schema and `STEP_CATALOG` in `src/shared/steps.ts`; generate its code in `scripts/builder.ts`; run it in `recorder/runner.ts`; add its fields to `studio/StepForm.tsx`; test in `builder.test.ts` |
| A database change | Add the next numbered `.sql` file and never edit an old one. Give new columns a default or allow null, so that older backups still restore |
| An API route | Validate input with Zod, check the required role in `security/auth.ts`, and audit sensitive actions |
| A setting | Extend `routes/schemas.ts` for projects, or `config.ts` and `.env.example` for the server |
| A capture status | Add a migration for the allowed values, then decide what it means in `services/verdict.ts` |
| A new browser version | Follow [Updating the browser](../README.md#updating-the-browser) |

**A change is finished when**

- it has a test that fails without it;
- type checks, lint, build and tests pass;
- the README describes any change in behaviour, and `KNOWN-LIMITS.md` any new limit;
- the checklist in `QUALITY-PLAN.md` and the status in this document are up to date.
