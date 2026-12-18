import { randomBytes, createHash } from 'node:crypto';
import type { Db } from '../../src/server/db/index.js';

/** Inserts a project, scenario, checkpoint, and a completed run with one item, for DB tests. */
export async function seedRun(db: Db, opts: { checkpoints?: string[]; name?: string } = {}) {
  const suffix = randomBytes(4).toString('hex');
  const project = (await db.query<{ id: string }>(
    `INSERT INTO projects (name, settings) VALUES ($1, '{}') RETURNING id`, [`p-${suffix}`])).rows[0];
  const scenario = (await db.query<{ id: string }>(
    `INSERT INTO scenarios (project_id, name, script_path) VALUES ($1, $2, $3) RETURNING id`,
    [project.id, opts.name ?? 'scenario', `s-${suffix}.mjs`])).rows[0];
  const run = (await db.query<{ id: string }>(
    `INSERT INTO runs (project_id, environment, base_url, status, finished_at)
     VALUES ($1, 'test', 'http://x', 'completed', now()) RETURNING id`, [project.id])).rows[0];
  const item = (await db.query<{ id: string }>(
    `INSERT INTO run_items (run_id, scenario_id, viewport, browser_key, status)
     VALUES ($1, $2, 'desktop', 'test-browser', 'done') RETURNING id`, [run.id, scenario.id])).rows[0];
  const defs: Record<string, string> = {};
  for (const key of opts.checkpoints ?? ['checkout']) {
    defs[key] = (await db.query<{ id: string }>(
      `INSERT INTO capture_definitions (scenario_id, key) VALUES ($1, $2) RETURNING id`, [scenario.id, key])).rows[0].id;
  }
  return { projectId: project.id, scenarioId: scenario.id, runId: run.id, itemId: item.id, defs };
}

export async function artifact(db: Db, label: string): Promise<string> {
  const sha = createHash('sha256').update(`${label}-${randomBytes(8).toString('hex')}`).digest('hex');
  await db.query(`INSERT INTO artifacts (sha256, size_bytes) VALUES ($1, 10) ON CONFLICT DO NOTHING`, [sha]);
  return sha;
}

/** Creates a head at `revision` pointing at `sha` (simulates an earlier promotion). */
export async function headAt(db: Db, defId: string, viewport: string, revision: number, sha: string | null): Promise<string> {
  const head = (await db.query<{ id: string }>(
    `INSERT INTO reference_heads (capture_definition_id, viewport, browser_key, current_revision, current_sha256)
     VALUES ($1, $2, 'test-browser', $3, $4) RETURNING id`, [defId, viewport, revision, sha])).rows[0];
  return head.id;
}

/** Inserts a capture row as the executor would have, comparing against the head's current state. */
export async function capture(db: Db, args: {
  runId: string; itemId: string; defId: string; status: string; currentSha: string | null;
  headId?: string | null; referenceRevision?: number; referenceSha?: string | null; viewport?: string; scriptRevision?: string;
}): Promise<string> {
  const row = (await db.query<{ id: string }>(
    `INSERT INTO captures (run_id, run_item_id, capture_definition_id, viewport, browser_key, status,
        reference_head_id, reference_revision, reference_sha256, current_sha256, stability)
     VALUES ($1, $2, $3, $4, 'test-browser', $5, $6, $7, $8, $9, $10) RETURNING id`,
    [args.runId, args.itemId, args.defId, args.viewport ?? 'desktop', args.status, args.headId ?? null,
      args.referenceRevision ?? 0, args.referenceSha ?? null, args.currentSha,
      JSON.stringify({ scriptRevision: args.scriptRevision ?? 'script-rev-1', stable: true })])).rows[0];
  return row.id;
}
