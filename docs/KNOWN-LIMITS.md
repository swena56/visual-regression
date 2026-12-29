# Known limits and decisions

What the system does on purpose, and where those choices stop working. Read this before relying on the app for a decision.

## Visual comparison

- Any pixel change counts as a visual change by default (`maxMismatchPct` = 0). It can be raised for the project, or for one checkpoint with a reason.
- Images are compared after masks are applied. Masked areas are excluded from the mismatch count but still stored.
- A mask is as large as the element it covers. If the changing text also changes the size of the element, the mask changes with it and the page still does not settle: mask a parent with a fixed size instead.
- An ignored area is a fixed rectangle in the image. It does not follow content that moves, and it does not help a page that never settles.
- Stability is judged by pixel-equal consecutive frames. A page that never settles is reported as `unstable`, not as a change, and is never auto-accepted.
- The Docker image pins Chromium and the fonts to a dated Debian archive, so security updates for the browser arrive only when someone moves that date (README, Updating the browser). Outside Docker, the browser is whatever Puppeteer or `CHROMIUM_PATH` provides. Each capture and reference records the exact browser version, and the Review Queue points out a difference.

- Setting a checkpoint aside means a real change there can be released unnoticed until the end date. It is limited to 90 days and always listed, but nothing reminds you when it ends: the checkpoint simply counts again.
- A pass on retry counts as a pass. It is labelled, and the first result stays visible, so check **Insights** for checkpoints that need it often.

## What changed on a page

- Severity and causes are advice for the reviewer. They never change whether a capture passes.
- A reference made before explanations were added has no recorded page. Its changes have no severity until a run matches it exactly once.
- Elements are matched within the same parent, by id, test id, tag, classes, text and order. One that moved to another container, or a page that was largely rewritten, shows as removed and added. For a button or heading, that means high severity although it is still on the page.
- Not seen: content of frames, closed shadow roots, canvas content and pseudo-elements. A change there is listed as "pixels changed" on the element around it. Pages with more than 3,000 visible elements are recorded up to that number.
- Text on the page is stored with the capture, as it already is in the screenshot. Typed field values and masked content are not stored, and secret variables and sign-in passwords are removed.
- The screenshot of a failed scenario has the masks the script set with `mask`, but not those of single checkpoints. It may show whatever was on the page.
- The timeline has steps by itself only for scenarios made in the builder, and needs Node 22.15 or newer. Hand-written scripts name their steps with `actions.step('…')`.
- Recording a page adds 0.2 to 1.4 seconds per checkpoint and 3 to 30 kB of storage (measured on 240 to 3,000 elements, on a busy one-core machine). Identical pages are stored once.
- An unstable page takes about a second longer, to see which element keeps changing.

## Reference integrity

- Reference history is append-only, enforced by a database trigger. Rollbacks add a revision; they never rewrite one. The one exception is deleting a project or a scenario, which deletes its history; the audit log keeps a record of the deletion.
- Retention keeps runs that sourced a promoted reference, so every current reference can be traced to its source run. Deleting such a run requires deleting the reference history, which the app does not offer.
- Imported projects start with their references as the first revision, attributed to the importer. Their history before the export is not carried over.

## Security

- Sign-in passwords are encrypted with a key derived from `SECRET_KEY`. Losing that key makes stored passwords unrecoverable; back it up separately from the database.
- Access is by API token or single sign-on (OIDC). Tokens are stored as hashes and shown once; they can expire. Revoking the last admin token is refused.
- A run on a preview address sends sign-in details and secret variables to it. Only the project's list of preview hosts limits where. It is checked when the run starts, so removing a host does not stop **Retry failed** on an older run.
- An expired sign-in is only noticed when the profile has a success selector, a signed-out selector, or is a login form. **Check sign-in** shows the page so that you can judge for yourself.
- Single sign-on is tested against a mock provider, and there is a test for a real Keycloak that CI runs. It has not been tried with the team's own provider. The role is fixed at sign-in, so removing someone from a group at the provider takes effect when their session ends (`OIDC_SESSION_HOURS`, default 8). Signing out does not sign out of the provider. Only signed ID tokens (RS, PS and ES algorithms) are accepted. SSO sessions are not included in backups; people sign in again after a restore.
- The sign-in cookie is HttpOnly and `SameSite=Strict`. It is `Secure` automatically when the server runs with TLS (`TLS_CERT_FILE`/`TLS_KEY_FILE`). When HTTPS ends at a reverse proxy, set `COOKIE_SECURE=true`; without it the cookie can be sent over plain HTTP.
- `npm run cert` makes a self-signed certificate for local use. Browsers warn about it, and it is not a substitute for a real certificate on a shared server. Renewed certificate files are reloaded within `TLS_RELOAD_SECONDS` or on SIGHUP, but there is no ACME client: something else (certbot, a proxy) has to obtain and renew the certificate.
- Open local mode (no tokens and no single sign-on) trusts the `X-Reviewer` header. The server refuses to start that way on an address other machines can reach, unless `ALLOW_OPEN_ACCESS=true`.
- Anyone who may start runs can have a commit status written to any repository `GITHUB_TOKEN` can write to. Limit the token to the repositories you test.
- **Analyze with Claude** sends the capture's screenshot (and diff image) to Anthropic's API. It needs the editor, reviewer or admin role, is capped by `AI_DAILY_LIMIT` per rolling 24 hours across the server, and caches one result per capture. The cap counts calls, not tokens.
- Navigation in the recorder is limited to the environment's origin. Scripts run in their own process. With the sandbox, which Docker requires by default, they cannot see the server's files either. With `SCRIPT_SANDBOX=auto` on a host that does not allow it, **a script can read the server's secrets** ([EXECUTION.md](EXECUTION.md#isolation)). The Monitor page says which of the two applies. Custom JavaScript steps in the recorder and step debugger run the same way; listeners and timers they set up end with the step.

## Execution

- The network list of a project covers a script's own requests only in a sandbox, and in the recorder and step debugger only pages.
- With a network list, the worker's own `HTTP_PROXY` is not used, so it does not work behind a company proxy.
- Grouping by cause compares texts. Two different problems with the same message end up together.
- A browser is kept ready per worker, not per slot. With several slots, only one of the scenarios that start together gains from it. With more slots than processors, scenarios open their browsers one after another, because side by side each takes longer than both in turn.
- `RUN_MEMORY_MB` and `RUN_CPU_SECONDS` are checked once a second and only on Linux. The script's own memory limit works everywhere.
- Killed workers are noticed after `ORPHAN_TIMEOUT_MS` (60 s). Until then their scenarios show as running.
- A scenario that already took a screenshot is not repeated by itself when its worker is lost. Use **Retry failed**.
- Resetting test data and running scenarios in parallel do not go together, because all of them share the data. Set the project to one scenario at a time.
- A dark screen size only answers what the page asks the browser. Whether the page has another switch for its theme is not known here.
- At pixel ratio 2 a picture has four times as many pixels. A long page then takes several times as long, and more memory.
- The recorder and the debugger always show pixel ratio 1.
- Touch input is not emulated: a phone is a narrow screen with a mouse.
- With a table, every row starts a browser. 146 rows on one processor take about half an hour per screen size, so tag a few rows for the check after a deploy.
- All rows share one script. A step that fails for one row only has to be marked optional, or the row belongs into a scenario of its own.
- An older version of the server cannot run scenarios with a table: they fail there.
- Step pictures cover password and card fields and what the script masked. Anything else on the page is visible in them, as in the screenshots themselves.
- Pictures of steps show what is on the screen, not the full page, and are skipped when one takes longer than 1.5 s.
- Fonts are compared by name, style and version, through fontconfig. Where that is missing, a difference in fonts is not noticed.
- Tokens can be limited to projects, people using single sign-on cannot.

## Operations

- Schedules run only where `WORKER_ENABLED=true`. When a scheduled start fails (for example the environment was removed), the dashboard shows the reason under the schedule until a start succeeds. A webhook or Slack channel can be told as well (README, Notifications); there is no email.
- Backups are logical (JSON per table) plus file copies. All tables come from one database snapshot; image files are copied afterwards, so files from runs that finish during the backup may be included without their rows (harmless, and removed by retention). Scripts edited during the backup may be newer than their revision rows.
- Reading a backup back proves that its files are intact, not that a restore works on your server. Try one now and then.
- Restore needs an empty, migrated database. It accepts backups from the same or an older server version (newer columns take their defaults), not from a newer one. Stop the app first.
- The selector check in the debugger runs the scenario's steps for real against the chosen environment (it clicks, types and submits forms). Point it at a test environment.
- Automatic clean-up is off unless `RETENTION_INTERVAL_HOURS` is set, because it deletes. Retention is off for a project unless it sets `retentionDays`. Its preview is the only safe way to see what it will delete.

## Git

- Scenarios and scripts are shared by all branches; only references are separate. A scenario edited for one branch also runs on the others.
- Set the project's default branch before the first CI run. If it is wrong, runs of the real default branch keep their own references as if it were a side branch.
- The merge base is matched against the last 200 first-parent commits. A reference approved in a run without Git details, or restored by a rollback, counts for every branch.
- Without **Carry approvals over**, a change approved on a branch is approved again after the merge. With it, an identical image is accepted even if that branch was never merged.
- References of merged or abandoned branches are kept, with their images, because the history is append-only.
- Commit statuses are sent to GitHub only.
- When a run for another commit starts on a side branch, unfinished runs for that branch stop. Starting CI again for an old commit therefore stops the run of the newest one.

## Data

- Recorder sessions live in server memory; a restart ends them.
- Audit events and reference revisions are never deleted by the app.
- Export files contain reference images and scripts in full. They can be large, and they are not encrypted. Environment variable values are left out unless `?includeEnv=true` is used; sign-in profiles are never exported.
- Thumbnails are a cache under `DATA_DIR/thumbs`. They are deleted with their image and pruned by retention; deleting the folder is always safe.
