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
- Access is by API token only. Tokens are stored as hashes and shown once. Revoking the last admin token is refused.
- The sign-in cookie is HttpOnly and `SameSite=Strict`. Set `COOKIE_SECURE=true` behind HTTPS; without it the cookie can be sent over plain HTTP.
- Open local mode (no tokens) trusts the `X-Reviewer` header. Do not expose a server in that state.
- Navigation in the recorder is limited to the environment's origin. Scripts run with full access to the network they are on; treat scenario scripts as trusted code.

## Operations

- Schedules run only where `WORKER_ENABLED=true`. There is no alerting if a schedule fails to start; check the dashboard or the server log.
- Backups are logical (JSON per table) plus file copies. They are not point-in-time. Run them while the app is idle for a fully consistent snapshot.
- Restore needs an empty database that has the same migrations. Stop the app first.
- Retention is off unless a project sets `retentionDays`. Its preview is the only safe way to see what it will delete.

## Data

- Recorder sessions live in server memory; a restart ends them.
- Audit events and reference revisions are never deleted by the app.
- Export files contain reference images and scripts in full. They can be large, and they are not encrypted.
