# Review and roadmap: from "it changed" to a release decision

Written 2026-12-24 from the code on `quality-pass` (`1f9bafc`). The aim is to shorten the time between noticing a visual regression, understanding its cause, and deciding whether to release.

[QUALITY-PLAN.md](QUALITY-PLAN.md) tracks delivery, security and operations. This document covers review, diagnosis, noise and measurement, and says what each phase needs before it counts as done.

**1.0.** Phases A and B are built, and from phase D repeating what failed and stopping outdated runs. The rest is not planned for 1.0; see [ROADMAP.md](ROADMAP.md#not-in-10).

## What the review found

The architecture is sound and stays as it is: a Fastify API and worker, PostgreSQL as store and queue, one process and browser per scenario run, images stored by content, and an append-only reference history. No rewrite is needed for anything below.

### Already there

| Area | What exists |
|---|---|
| Review | Synchronised zoom and pan, slider, overlay, blink, highlights, full screen, minimap, keyboard control, filters, selection in bulk, identical changes gathered into one decision |
| Comparison | Perceptual per-pixel colour distance (pixelmatch, YIQ), anti-aliasing option, an inserted or removed section recognised, ignored areas, masks, project thresholds |
| Authoring | Builder, recorder, step groups, step debugger, script history, variables per environment |
| Execution | Separate process without server secrets, memory and time limits, takeover of lost work, cancellation |
| CI | Server-side verdict, branch baselines, GitHub commit statuses, signed webhooks, Slack |
| Access | Tokens, single sign-on, four roles, audit log, encrypted secrets |

### What cost reviewers time

| # | Finding | Effect | Phase |
|---|---|---|---|
| F1 | A capture said *where* pixels changed, never *what* changed on the page | The reviewer had to work out the cause by eye | A, done |
| F2 | Every change looked equally important | A missing button and a shifted shadow waited in the same list | A, done |
| F3 | Changed regions could not be clicked | Finding the cause of a region meant stepping through all of them | A, done |
| F4 | A failed scenario left an error message and *counts* of errors | Diagnosing meant running it again by hand | A, done |
| F5 | An unstable page showed where it flickered, not which element did | Masks were found by trial and error | A, done |
| F6 | Sign-in passwords, cookies and tokens in addresses were not removed from stored messages. Secrets with a quotation mark in them escaped redaction | Credentials could be read by any viewer | A, done |
| F7 | Failed responses (4xx, 5xx) of scripts, images and API calls were not recorded | The usual cause of a broken page was missing | A, done |
| F8 | The Review page opened the newest capture, the last in the list | Going on to the next one skipped the rest | A, done |
| F9 | The time of a decision was not stored, and flakiness was not measured | No way to tell whether anything improves | A, done |
| F10 | One threshold for the whole project | A noisy chart forces a looser check on every page | B |
| F11 | Masking an unstable element means editing the scenario | The fix for flakiness is several pages away | B |
| F12 | One comment per capture, no owner | Discussion happens elsewhere and is lost | C |
| F13 | GitHub only, no JUnit file, no retry of only what failed | Extra work in other CI systems | D |
| F14 | One browser engine | Firefox-only regressions are not seen | E |

## Principles

1. **Pixels decide, explanations advise.** Whether a capture passes depends only on its image and the stored settings. Severity, causes and flake rates never turn a red result green.
2. **Unknown is said, not guessed.** Without a recorded page for the reference, a change has no severity. An average without data is a dash, not a zero.
3. **Suggestions need a person.** Masks and ignored areas are proposed; a reviewer applies them.
4. **Rules, not a model.** The same two pages always give the same explanation, and the rule that decided is shown.

## Phase A: Explain every result (built)

**What it does**

- Each capture stores the page behind it: visible elements, their text, position and 32 computed styles, compressed. Typed field values and masked content are never read, and secrets are removed before saving.
- A change lists the elements added, removed, moved, resized, restyled or reworded, with the component they belong to. Each changed region links to its cause, and each cause can be shown on the image.
- Severity follows fixed rules, first match wins:

| Severity | Rule |
|---|---|
| high | A control or heading was removed; the page became wider; or a quarter of the image or more changed |
| low | Under 0.1% of the pixels differ and no element changed |
| medium | Everything else |

- Captures can be sorted and filtered by severity, and grouped by component, so a header change on many pages is one decision even when screen widths differ.
- A failed scenario keeps a screenshot, the failing step and line, and a timeline of steps, navigation, failed requests and errors.
- An unstable capture names the element that keeps changing and gives a selector for a mask.
- `vr-ci.mjs` prints what changed, most severe first.
- **Insights** per project: unreliable checkpoints, components that change most, time to a decision, scenario duration, and coverage.

**Migration.** `018_explanations` only adds nullable columns and indexes, so an older server keeps working on the new schema. Existing references have no recorded page. Each gets one with the next run that matches it exactly; until then its changes have no severity. Decisions made earlier have no time and are left out of the averages.

**Tests.** `pageDiff`, `redact`, `explain` (real scripts, browser and database), `insights`, and `explainUi` (the web pages, with accessibility checks at 390, 820 and 1440 px).

## Phase B: Less noise (built)

**Depends on** A, for causes, selectors and the flake measure.

| Work | Accepted when |
|---|---|
| Thresholds per checkpoint (F10) | A checkpoint can override the project's limits. The capture stores the values used and who set them. Loosening one never affects another. |
| Mask from the review page (F11) | An unstable element can be masked with one confirmation, which adds the selector to the scenario as a new revision. For hand-written scripts, the exact line to add is shown instead. |
| Known-unstable checkpoints | A checkpoint can be set aside with a reason and an end date. It still runs, stays visible in the verdict and in CI output, and counts again after that date. |
| Causes of flakiness | A checkpoint that came and went shows the elements that differed in the failed run. |

**Migration.** New nullable columns on `capture_definitions`; the verdict gains a field for what was set aside, so `vr-ci.mjs` must be updated with the server.

**Tests.** The verdict with overrides and set-aside checkpoints, expiry of the end date, a mask added to a generated and refused for a hand-written script, two people editing one checkpoint.

**Measured by** the share of changes that are rejected or come and go, on the Insights page.

## Phase C: Deciding together

**Depends on** A, for components.

| Work | Accepted when |
|---|---|
| Comment threads (F12) | Several people can comment on a capture, optionally on a region or element. Earlier comments are kept. Existing comments become the first in their thread. |
| Owners | Owners are set by scenario tag, page or component in project settings. A change shows its owner, and the list can be filtered to "mine". |
| Routing | A webhook or Slack message can be limited to an owner, and lists only their changes. |
| Release gate | One request answers whether a commit may be released, with the reasons, over all projects that must pass. Rules such as "no high-severity change pending" can only add conditions to the verdict. |

**Migration.** New tables for comments and owners. `review_comment` stays readable for one release.

**Tests.** Rights per role, routing with overlapping rules, a gate with a missing or cancelled run (never a pass), and keyboard use of threads.

## Phase D: CI beyond GitHub

**Depends on** nothing in B or C. Can be done first if a team uses GitLab.

| Work | Accepted when |
|---|---|
| Packaged runner with JUnit and JSON output (F13) | A CI system shows each checkpoint as a test, with the cause in the failure text and a link to review. |
| Retry only what failed | Retrying creates new results for failed items and keeps the first ones. A result that passed only on retry is marked as such. |
| Replace outdated runs | A newer commit on the same branch cancels queued and running work of the older one, which reports as replaced and not as passed. |
| GitLab statuses | The same behaviour as for GitHub, against a mock server and once against a real project. |
| Preview addresses | The base address can be set per run, limited to hosts the project allows. |

**Migration.** Run items gain an attempt number. The verdict uses the last attempt.

**Tests.** JUnit output checked against the schema, retry during cancellation, a refused host including redirects to one.

## Phase E: More browsers and variants

**Depends on** B, because each variant multiplies the noise.

| Work | Accepted when |
|---|---|
| Firefox through Puppeteer (F14) | A project can run Chromium and Firefox. Each has its own references (`browser_key` already separates them). Repeating a run 20 times gives no change on either. |
| Themes and locales | A scenario can run per colour scheme and locale, with separate references, chosen like viewports. |
| Data-driven scenarios | One scenario runs once per row of a small table, with stable checkpoint names. |

**Migration.** The checkpoint identity grows by variant. Existing references become the default variant without being approved again; this needs a rehearsal on a copy of real data.

**Tests.** The migration on a populated database, references that do not leak between variants, and queue time with the full matrix.

## Phase F: Limits on running code

**Depends on** an audience beyond one trusted team; until then the process isolation in place is the chosen level.

| Work | Accepted when |
|---|---|
| Container per scenario, with processor and network limits | A hostile script cannot read other files or reach a host that is not allowed. |
| Roles per project | A user sees only the projects they were given, on every route, in search, insights, images and exports. |

## Where this departs from the brief

These follow the owner's decisions of 2026-12-22 and were not reopened:

- **WebKit** is not planned. The tool stays on Puppeteer, which does not drive it.
- **Roles per project** and **container isolation** wait for a wider audience (Phase F).
- **Signing in is not forced** for local use. A server that other machines can reach refuses to start without it, unless told otherwise.

## Order

1. **B**, because noise costs every reviewer on every run.
2. **D**, the retry and replace parts, which save the most machine time.
3. **C**, once several people review the same project.
4. **E**, then **F**, when someone needs them.

Before starting B, let the Insights page collect a few weeks of real runs. Its list of unreliable checkpoints shows whether thresholds or masks matter more.
