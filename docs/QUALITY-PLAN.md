# Plan: from working tool to professional product

Written 2026-12-22 from a review of the working tree (uncommitted changes on top of `32ac430`).
[ROADMAP.md](ROADMAP.md) tracks gaps in shipped features; this plan covers what has to change before other teams can depend on the tool.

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
| D3 | Starting a second worker takes over items the first is still running (`recoverOrphans(…, 0)` in `jobs/worker.ts`) | Reproduced | 1 |
| D4 | Chromium is not pinned: the Dockerfile installs whatever Debian ships that day, while `BROWSER_KEY` stays the same. A rebuild can change rendering under existing references | Read | 1 |
| D5 | The `locale` setting only changes a request header. With `de-DE`, the page still sees `en-US` and formats `1,234.5` | Reproduced | 1 |
| D6 | A database error during the 500 ms cancel check is an unhandled rejection, which ends the whole server. An unhandled error in a scenario script does the same | Read | 1 |
| D7 | Comparison blocks the API: a 1440×8000 image stalled the event loop for 1.25 s (1-core machine) | Reproduced | 1 |
| D8 | The raw mismatch count is computed but dropped; `masked_mismatch_pixels` stores a copy of `mismatch_pixels` | Read | 1 |
| D9 | Saving settings or a sign-in profile reads then writes without a lock, so simultaneous edits can be lost | Read | 1 |
| D10 | Any **viewer** can read project `env` values, directly or with `export?includeEnv=true`, though these may hold secrets | Route rule reproduced | 2 |
| D11 | Scripts share the server process, so they can read `SECRET_KEY` and `DATABASE_URL`. An endless loop freezes the API, and the timeout cannot stop it | Read | 2 |
| D12 | `npm audit --omit=dev`: 14 findings, 12 high (including sharp, zod, @fastify/static) | Reproduced | 2 |
| D13 | Projects and scenarios have no delete or archive route, and the database refuses to delete a project with history | Reproduced | 4 |
| D14 | A recording did not include opening the page, so its checkpoints captured a **blank image** that passed forever once approved | Fixed 2026-12-22 | 1 |
| D15 | A capture on an empty tab or a browser error page counted as a normal result | Fixed 2026-12-22 | 1 |
| D16 | Setup mistakes showed only `validation_failed`, and addresses without `http://` were accepted | Fixed 2026-12-22 | 4 |
| D17 | Script revisions record the author from the `X-Reviewer` header (`routes/scenarios.ts`) instead of the signed-in user, so the name can be faked | Read | 2 |

## Stage 0: Make the work safe

Small, and first, because the work exists only on one machine.

- [x] Ignore `.env.*` except `.env.example`, in both `.gitignore` and `.dockerignore`.
- [x] Line endings: `.gitattributes` already stores files as LF. Some working copies are still CRLF, which is harmless.
- [x] Commit the outstanding work in reviewable pieces (branch `stage-0-safe-work`).
- [ ] Push to a private remote. Needs the owner to choose one.
- [ ] CI on every push: typecheck, lint, build, tests, image build, `npm audit`. Run browser tests as a separate job.
- [x] Add ESLint (`npm run lint`) with `no-floating-promises`, which targets the D6 class of bug. Ten React hook dependency warnings remain; the script fails if there are more.
- [ ] Decide on Prettier. It would rewrite about 86 files in one commit.
- [x] Set a tested Node version: 22, as in the Dockerfile (`.nvmrc`, `engines`). On Node 26, Puppeteer's Chrome download unpacked incompletely.
- [x] Correct the README, which still listed SSO as not built.

**Done when** a fresh clone builds and passes in CI, and a failing check blocks merging.

## Stage 1: Results you can trust

The tool's whole value is that green means unchanged.

- [x] **Server-side verdict (D1, D2).** `GET /api/runs/:id/verdict` returns pass, fail, incomplete or pending with counts. The CI runner uses it and exits non-zero for anything cancelled, partial or empty.
- [ ] `scripts/repeatability.mjs` still reads only the first 500 captures of a run; page through all of them.
- [x] **Missing-checkpoint detection.** A run that does not capture an approved page of its scenarios is incomplete and names it. Pages removed on purpose can be retired. Still open: the dashboard does not show it, and a run filtered by tag does not notice a scenario that lost the tag.
- [ ] **Real browser pinning (D4).** Pin the base image by digest and the exact Chromium and font versions. Derive the browser key from the actual version. When it changes, offer a guided re-baseline.
- [ ] **Worker ownership (D3).** Recover only stale heartbeats, and require the matching `worker_id` when finishing an item.
- [ ] **Failure containment (D6).** Done: the cancel check handles database errors, with a test. Left: unhandled errors in scenario scripts, and a test that restarts the database mid-run.
- [ ] **Comparison in worker threads (D7).**
- [ ] Fix locale emulation (D5), the raw mismatch count (D8) and settings concurrency (D9).
- [ ] Validate all configuration at startup. A non-numeric `WORKER_CONCURRENCY` currently starts zero workers without an error.

**Done when** every defect above has a regression test, two workers share a queue safely, and killing the database or a worker mid-run never gives a green result.

## Stage 2: Security

- [ ] **Isolate scripts (D11).** Run each item in a separate process, then a container, with no server secrets, a memory and CPU limit, a hard kill and a network allowlist. Apply the same to the recorder's custom code.
- [ ] Turn the Chromium sandbox back on where the host allows it; the image disables it.
- [ ] **Secret variables (D10).** Encrypted, write-only, redacted from logs; exporting values becomes admin-only.
- [ ] **Per-project roles.** Roles are server-wide today, so every user sees every project.
- [ ] Update vulnerable dependencies (D12) and automate updates.
- [ ] Add a Content Security Policy and related headers, and rate limits on sign-in and expensive routes.
- [ ] Make open mode explicit: refuse to start on a non-local address without authentication unless a flag allows it.
- [ ] Support `SECRET_KEY` rotation. Test sign-in against a real identity provider.
- [ ] Write a threat model, then get an outside review.

**Done when** a hostile script cannot read server secrets or stall the API, and there are no unexplained high-severity findings.

## Stage 3: Fit the development workflow

The largest product gap compared with commercial tools.

- [ ] **Git context on runs**: branch, commit, pull request, build URL.
- [ ] **Branch baselines.** A branch falls back to its merge base's references; approvals stay on the branch until it merges. This changes the reference model, so write a design document first.
- [ ] **Pull request checks** for GitHub, then GitLab: status, summary and a review link. Approving in the tool turns the check green.
- [ ] **Published CLI** (`npx`) with JUnit and JSON output, replacing the copied script. Add a GitHub Action.
- [ ] **Preview URLs**: override the base URL per run, limited to allowed hosts.
- [ ] **Notifications**: signed webhooks first, then Slack and email, including failed schedules.
- [ ] Retry failed items only, and cancel runs replaced by a newer commit.

**Done when** two open pull requests can change the same page without affecting each other, from push to approval.

## Stage 4: Review experience

- [x] **Add pages**: paste a list of paths, choose viewports, and get one scenario per page plus a first run.
- [x] **Diffs for images of different sizes**: the shared part is compared, added or removed areas count as changed and are highlighted.
- [x] **Recognise moved content**: one inserted or removed section is found and only it is marked. Not covered: several separate insertions in one page, and content that moves without changing the image height (a page shorter than the screen, or a visible-area capture).
- [ ] **Group identical changes**, so one header change across 80 captures is one decision.
- [ ] **Ignore regions drawn on the image**, saved to the checkpoint, plus per-checkpoint thresholds.
- [ ] **Flake handling**: a per-checkpoint flake rate, and quarantine that stays visible.
- [ ] Assignment and comment threads.
- [ ] **Archive and delete** for projects and scenarios (D13), keeping the audit trail.
- [ ] **Readability** ("hard to read ui" in `todo.md`): type scale, contrast, density, empty and error states.
- [ ] **Accessibility** to WCAG 2.2 AA, with automated checks in CI.
- [ ] Live updates by Server-Sent Events instead of polling.
- [ ] Split `ReviewPage.tsx` (1,233 lines) and `ScenarioStudio.tsx` (1,171) before adding to them.
- [ ] Run the tool on its own UI.

**Done when** a new reviewer can clear a 100-capture run without help, and the main pages pass accessibility checks.

## Stage 5: Operations at scale

- [ ] Structured logs with request and run IDs. Request logging is off today.
- [ ] Metrics (queue depth, run time, failure and unstable rates, disk use) with sample alerts, and separate liveness and readiness checks.
- [ ] Separate API and worker services. This needs script delivery through the database, because workers read a local folder.
- [ ] S3-compatible storage behind the existing artifact store.
- [ ] Automatic retention and backups, with a scheduled restore test. Both are manual commands today.
- [ ] Graceful shutdown within Docker's stop timeout: hand items back instead of waiting for them.
- [ ] Load test with agreed targets (suggested: 10,000 captures a day, 4 workers, review list under 300 ms).
- [ ] Runbooks for upgrade, rollback, a full disk and a lost key.

**Done when** the load target holds for a day, and someone else can restore the service from the runbook alone.

## Stage 6: Product and breadth

- [ ] Versioned releases, changelog, published images, a tested upgrade path, and a license.
- [ ] OpenAPI description generated from the existing Zod schemas, with a stable `/v1`.
- [ ] User documentation: getting started, writing stable tests, CI recipes, troubleshooting.
- [ ] Storybook import, which brings many captures for little setup.
- [ ] High-density screens, and Firefox if someone asks for it. WebKit is out of scope.
- [ ] Trends: change rate, flake rate, time to review.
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
