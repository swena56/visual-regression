# Changelog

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
