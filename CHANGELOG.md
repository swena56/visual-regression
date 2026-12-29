# Changelog

## 1.1.0

Runs that recover or say why not, references that nothing can replace by accident, and one scenario for many pages. How it works is in [docs/EXECUTION.md](docs/EXECUTION.md).

**Added (database migrations 022 to 024)**

- **One scenario, one run per row of a table.** Steps use `{{row.name}}`, scripts `row.name`. Every row has its own result and can be repeated alone, and a `tags` column picks a few rows for a quick check.
- **Dark mode, language and pixel density** per screen size, each with references of its own.
- **A grid in Review** for many new screenshots: untick what looks wrong, promote the rest.
- Ten clear states for a scenario run, with a new result `timed_out`, a live log, and a **Monitor** page for workers and the queue.
- A **Diagnostics** page for every scenario run: pictures before each step, console, requests, HTML, resources, and what is different from the last time it worked.
- Unstable pages keep the frames that differ and get advice on the cause.
- `./run.sh` starts on a machine with one processor. Docker used to refuse the worker, whose default is two.
- **Check address** when a project is created and in its settings, with the browser that will test it.
- Failures say what to do: certificate, unknown host, nothing listening, slow page, missing element, blocked host, expired sign-in. The recorder says why a page did not open.
- A run whose site cannot be reached stops after two scenario runs instead of trying every one.
- **Check sign-in** on a profile shows the page after signing in, and a selector can tell that a session has expired.
- **Find pages** fills the list in Add pages from the site's links and sitemap.
- A setup list on the project page, and a warning for scenarios that never take a picture.
- `vr-ci.mjs` and webhook messages name the cause that failures share (`causes` in the verdict).
- `vr-ci.mjs --base-url` tests a preview deployment. Its host has to be on the project's list of preview hosts.
- **Run after a deploy** on the project page: the runner, the server's certificate, a token for the project, and the finished command. `vr-ci.mjs --git` records the checked-out commit, and `--ca` trusts a self-signed server. A certificate that is not trusted now fails at once instead of after two minutes.
- Automatic backups are read back after writing. `BACKUP_COPY_DIR` gets a copy of each.
- **Ignore certificate errors** per environment, for sites with a self-signed certificate. Off by default.
- Project settings for when a page is ready, resetting test data, which hosts scenarios may reach, scenarios at the same time, and what is recorded.
- A sandbox for every script, and in Docker a `worker` container of its own for scenarios. Scripts no longer see the server's secrets or files.
- A project's list of hosts also covers what a script requests by itself.
- **Failures by cause** on the run page and in Insights.
- One browser is kept ready, so a scenario started after a pause takes about 1.1 s instead of 3.5 s. With more slots than processors, browsers start one after another. Diagnostics shows what the start of a scenario spends its time on.
- Reference images are checked before they are used and once a day (`npm run verify`). Reviewers no longer overwrite each other without noticing.
- Tokens limited to projects. `Idempotency-Key` for starting runs. `vr-ci.mjs` rides out a restart of the server.
- `actions.step()`, `waitForHidden` and `waitForExpression` for scripts.

**The interface**

- The navigation is grouped, and shows how many checkpoints wait for review.
- Review starts with the most severe change; what passed comes last. Progress counts only captures that need a decision, and the next one after a decision is never one that passed. The sidebar is narrow there, which leaves more room for the images.
- A project lists how each scenario did in its last run.
- A run shows its results in proportion, and takes one line for a scenario that worked.
- **Undo** (`Ctrl+Z`) takes back the last approval or rejection.
- When a run is decided, Review offers to promote what was approved. Approving alone leaves the reference as it is.
- **Jump to…** (`Ctrl+K`) finds projects and recent runs, not only pages.
- The app opens on the Dashboard. A project without runs says there what to do next.
- A project remembers the environment chosen last, in this browser. The list of runs can show one project.
- In the scenario editor each step shows its kind, and the name, tags and viewports are next to the steps.

**Fixed**

- A page with an endless JavaScript animation failed, and one with an SVG animation never settled.
- A result was lost when the database was away at that moment.
- A cancelled run whose worker was gone was reported as failed.
- A clean-up could delete the file of an image that was being stored again.
- The recorder's browser was given the server's secrets, and a custom step could open the server's files in it.

**What behaves differently**

- A scenario that exceeds its time is `timed_out`, not `script_failure`. The verdict and exit codes stay the same.
- `POST /api/promotions` answers 409 for an image made in another environment than its reference, unless `acceptEnvironmentChange` is `true`. The Review page asks. Expect this once after every browser update.
- After signing in with a login form profile, a capture fails when both of the form's fields are visible, because the scenario is signed out. To capture the login page, use a scenario that does not sign in.
- Captures of a scenario that did not finish can no longer be promoted.
- The key of a checkpoint can have 200 characters in an export, for the name of the row before it. An older server cannot import such a file, nor run scenarios with a table.
- The browser is limited to 4 GB of memory per scenario (`RUN_MEMORY_MB`).

**When upgrading**

- Follow [docs/RUNBOOK.md](docs/RUNBOOK.md). Going back to 1.0 works without a restore.
- Scripts that read files outside `SCRIPTS_DIR` fail where the sandbox works. Put the files there, or set `SCRIPT_SANDBOX=off`.
- **In Docker, scenarios move to a new container, `worker`.** Start everything with `docker compose up -d`, not only `app`. It is limited to 4 GB and 2 processors (`WORKER_MEMORY`, `WORKER_CPUS`).
- Hosts that do not allow sandboxes, such as Ubuntu 24.04 as installed, need one setting first. Without it the worker does not start and no scenario runs ([runbook](docs/RUNBOOK.md#the-worker-refuses-to-start)).

## 1.0.0

The first version meant to be depended on by a team.

**Added since the last deployed version (database migrations 018 to 021)**

- Changes are explained: which elements were added, removed or changed, how severe that is, and what keeps an unstable page changing. Failed scenarios show the step, a screenshot and a timeline.
- Insights per project: unreliable checkpoints, components that change most, time to a decision, duration and coverage.
- **Start with…**: a step group that runs before a scenario, for hand-written scripts too.
- Limits for a single checkpoint, setting a checkpoint aside until a date, and masking an unstable element from the Review page.
- **Retry failed**, and `--retry-failed` in `vr-ci.mjs`.
- A run for another commit of a side branch stops unfinished runs for the earlier one. **On by default**; turn it off in the project settings.

**When upgrading**

- Follow [docs/RUNBOOK.md](docs/RUNBOOK.md). The migrations only add to the database.
- References made before this version have no recorded page, so their first change has no severity until a run matches them once.
- Copy `scripts/vr-ci.mjs` from this version to use `--retry-failed`.
