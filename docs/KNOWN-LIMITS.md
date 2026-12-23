# Known limits and decisions

What the system does on purpose, and where those choices stop working. Read this before relying on the app for a decision.

## Visual comparison

- Any pixel change counts as a visual change by default (`maxMismatchPct` = 0). Raising it is a per-project decision and should be recorded in the project's notes.
- Images are compared after masks are applied. Masked areas are excluded from the mismatch count but still stored.
- Stability is judged by pixel-equal consecutive frames. A page that never settles is reported as `unstable`, not as a change, and is never auto-accepted.
- Only the pinned Chromium build is used. Renders from a different browser or OS font set will differ; keep runs on the same image.

## Reference integrity

- Reference history is append-only, enforced by a database trigger. Rollbacks add a revision; they never rewrite one.
- Retention keeps runs that sourced a promoted reference, so every current reference can be traced to its source run. Deleting such a run requires deleting the reference history, which the app does not offer.
- Imported projects start with their references as the first revision, attributed to the importer. Their history before the export is not carried over.

## Security

- Sign-in passwords are encrypted with a key derived from `SECRET_KEY`. Losing that key makes stored passwords unrecoverable; back it up separately from the database.
- Access is by API token or single sign-on (OIDC). Tokens are stored as hashes and shown once; they can expire. Revoking the last admin token is refused.
- Single sign-on has been checked against a mock provider in the tests, not yet against a real one. The role is fixed at sign-in, so removing someone from a group at the provider takes effect when their session ends (`OIDC_SESSION_HOURS`, default 8). Signing out does not sign out of the provider. Only signed ID tokens (RS, PS and ES algorithms) are accepted. SSO sessions are not included in backups; people sign in again after a restore.
- The sign-in cookie is HttpOnly and `SameSite=Strict`. It is `Secure` automatically when the server runs with TLS (`TLS_CERT_FILE`/`TLS_KEY_FILE`). When HTTPS ends at a reverse proxy, set `COOKIE_SECURE=true`; without it the cookie can be sent over plain HTTP.
- `npm run cert` makes a self-signed certificate for local use. Browsers warn about it, and it is not a substitute for a real certificate on a shared server. Renewed certificate files are reloaded within `TLS_RELOAD_SECONDS` or on SIGHUP, but there is no ACME client: something else (certbot, a proxy) has to obtain and renew the certificate.
- Open local mode (no tokens and no single sign-on) trusts the `X-Reviewer` header. Do not expose a server in that state.
- **Analyze with Claude** sends the capture's screenshot (and diff image) to Anthropic's API. It needs the editor, reviewer or admin role, is capped by `AI_DAILY_LIMIT` per rolling 24 hours across the server, and caches one result per capture. The cap counts calls, not tokens.
- Navigation in the recorder is limited to the environment's origin. Scripts run with full access to the network they are on; treat scenario scripts as trusted code.

## Operations

- Schedules run only where `WORKER_ENABLED=true`. When a scheduled start fails (for example the environment was removed), the dashboard shows the reason under the schedule until a start succeeds. There is no external alerting (email, chat).
- Backups are logical (JSON per table) plus file copies. All tables come from one database snapshot; image files are copied afterwards, so files from runs that finish during the backup may be included without their rows (harmless, and removed by retention). Scripts edited during the backup may be newer than their revision rows.
- Restore needs an empty, migrated database. It accepts backups from the same or an older server version (newer columns take their defaults), not from a newer one. Stop the app first.
- The selector check in the debugger runs the scenario's steps for real against the chosen environment (it clicks, types and submits forms). Point it at a test environment.
- Retention is off unless a project sets `retentionDays`. Its preview is the only safe way to see what it will delete.

## Data

- Recorder sessions live in server memory; a restart ends them.
- Audit events and reference revisions are never deleted by the app.
- Export files contain reference images and scripts in full. They can be large, and they are not encrypted. Environment variable values are left out unless `?includeEnv=true` is used; sign-in profiles are never exported.
- Thumbnails are a cache under `DATA_DIR/thumbs`. They are deleted with their image and pruned by retention; deleting the folder is always safe.
