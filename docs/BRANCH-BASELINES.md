# Design: baselines per Git branch

Status: built 2026-12-23 (`services/baselines.ts`, migration 013). The owner decided that each branch has its own baselines and falls back to its merge base. Carrying approvals over is a project setting, off until the owner chooses otherwise.

## Goal

Two open pull requests can change the same page without affecting each other, and an approval made on a branch does not have to be repeated after the merge.

## Today

`reference_heads` holds one current image per checkpoint, viewport and browser. `reference_revisions` is its append-only history. Runs record `branch` and `commit_sha` but comparison ignores them.

## Model

- A project has a **default branch** (setting `defaultBranch`, `main` unless changed). All existing references belong to it.
- `reference_heads` gets a `branch` column; the unique key becomes checkpoint, viewport, browser and branch. The empty string means the default branch, so existing rows need no rewriting and a later rename of the default branch changes nothing.
- A run without a branch, or on the default branch, behaves exactly as today.

## Which image a branch run is compared with

1. The branch's own reference, if someone approved one there.
2. Otherwise the default branch's reference **as it was at the merge base**, so that work merged by others after the branch was cut does not show up as a change.
3. Otherwise, when the merge base is unknown or older than the recorded history, the default branch's current reference. The run says that it did this.

The server has no copy of the repository, so `vr-ci.mjs` sends the merge base and its last 200 first-parent commits. Step 2 picks the newest default-branch revision whose source run was made for one of those commits. CI must therefore fetch enough history (`fetch-depth: 0` in GitHub Actions); without it, step 3 applies.

The choice is made once per run and stored with the capture (`reference_head_id`, `reference_revision`), as today.

## Approving

Promotion writes to the head of the run's branch, creating it on first use. Conflict checks stay as they are, but only concern that branch. The dialog states the branch it will change. Rolling back works per branch.

## After the merge

The next default-branch run sees the approved change as a difference from the default branch's reference. With `carryOverApprovals` on, the approval is **carried over** when the captured image is byte-identical to one a reviewer promoted for the same checkpoint, viewport and browser on another branch in the last 90 days. This adds a revision of kind `merge`, naming the original reviewer, branch and capture. Anything not identical needs review as usual, and so does an image the default branch had before: running an old commit again must not undo newer approvals. This works for merge commits, squashes and rebases alike, because it does not need to know how the branch was merged.

## Also affected

| Area | Change |
|---|---|
| Missing-page check | Expects the pages resolved by the rules above. A page retired on a branch is retired only there |
| Review Queue, Reference Library | Show and filter by branch; the default branch is preselected |
| Retention | No change. History is append-only, so the images of old branches stay |
| Export | Default branch only |
| Backup, restore | New columns take their defaults when an older backup is restored |
| Commit statuses | No change |

## Decision left to the owner

**Turn on carry-over (`carryOverApprovals`)?** Recommended: yes. The risk is an image approved on a branch that was never merged: if the default branch later looks exactly like it, that is accepted without asking again. The alternative is approving every change twice.
