import { withTx, type Db } from '../db/index.js';
import type { ArtifactStore } from '../storage/artifacts.js';

interface Deps { db: Db; store: ArtifactStore }
export interface DiagnosticFile { kind: 'step' | 'dom' | 'frame_before' | 'frame_after' | 'frame_diff'; name: string; bytes: Buffer; atMs?: number }

/**
 * Held in shared mode while a file and its row are written, and alone while unused ones are deleted. Without it, a clean-up
 * could remove a file at the moment a new capture with the same content starts to rely on it.
 */
const ARTIFACT_LOCK = 0x56524146;
const MIME: Record<DiagnosticFile['kind'], string> = { step: 'image/jpeg', dom: 'text/html', frame_before: 'image/png', frame_after: 'image/png', frame_diff: 'image/png' };

/** Stores bytes and their row. Content stored before counts as new again, so no clean-up takes it in the next day. */
export async function keepArtifact({ db, store }: Deps, bytes: Buffer, mime: string): Promise<string> {
  return withTx(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock_shared($1)', [ARTIFACT_LOCK]);
    const { sha256 } = await store.put(bytes);
    await tx.query(
      'INSERT INTO artifacts (sha256, size_bytes, mime) VALUES ($1, $2, $3) ON CONFLICT (sha256) DO UPDATE SET created_at = now()', [sha256, bytes.length, mime]);
    return sha256;
  });
}

/** Keeps files about one scenario run, as long as this worker still holds it. */
export async function saveDiagnosticFiles(deps: Deps, item: { id: string; lease_id: string }, files: DiagnosticFile[], keepDays: number, captureId: string | null = null): Promise<void> {
  for (const [i, f] of files.entries()) {
    const sha = await keepArtifact(deps, f.bytes, MIME[f.kind]);
    await deps.db.query(
      `INSERT INTO run_artifacts (item_id, capture_id, kind, name, position, at_ms, sha256, expires_at)
       SELECT id, $3, $4, $5, $6, $7, $8, now() + $9::int * interval '1 day' FROM run_items WHERE id = $1 AND lease_id = $2 AND status = 'running'`,
      [item.id, item.lease_id, captureId, f.kind, f.name.slice(0, 300), i, f.atMs ?? null, sha, keepDays]);
  }
}

/** True for an artifact `a` that nothing refers to. The one list of everything that can. */
export const UNUSED_ARTIFACT = `
      NOT EXISTS (SELECT 1 FROM captures c WHERE a.sha256 IN (c.current_sha256, c.reference_sha256, c.diff_sha256, c.snapshot_sha256))
  AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.failure_sha256 = a.sha256)
  AND NOT EXISTS (SELECT 1 FROM run_artifacts d WHERE d.sha256 = a.sha256)
  AND NOT EXISTS (SELECT 1 FROM reference_revisions rr WHERE rr.sha256 = a.sha256 OR rr.previous_sha256 = a.sha256)
  AND NOT EXISTS (SELECT 1 FROM reference_heads h WHERE h.current_sha256 = a.sha256)`;

const BATCH = 200;
/** Deletes those of the given artifacts that nothing uses any more, rows and files. Returns how many, and their size. */
export async function deleteUnused({ db, store }: Deps, shas: string[]): Promise<{ files: number; bytes: number }> {
  const done = { files: 0, bytes: 0 };
  // In small steps, because captures wait while one is going on.
  for (let i = 0; i < shas.length; i += BATCH) {
    await withTx(db, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [ARTIFACT_LOCK]);
      const gone = (await tx.query<{ sha256: string; size_bytes: string }>(
        `DELETE FROM artifacts a WHERE a.sha256 = ANY($1) AND a.created_at < now() - interval '1 day' AND ${UNUSED_ARTIFACT} RETURNING a.sha256, a.size_bytes`, [shas.slice(i, i + BATCH)])).rows;
      // Before the lock is released. Should the commit fail, a row without its file is found by the integrity check; it is unused.
      for (const a of gone) await store.delete(a.sha256);
      done.files += gone.length;
      done.bytes += gone.reduce((n, a) => n + Number(a.size_bytes), 0);
    });
  }
  return done;
}

/** Removes diagnostic files past their time. The runs, their results and their text diagnostics stay. */
export async function expireDiagnostics(deps: Deps): Promise<{ expired: number; files: number; bytes: number }> {
  const rows = (await deps.db.query<{ sha256: string }>('DELETE FROM run_artifacts WHERE expires_at < now() RETURNING sha256')).rows;
  const { files, bytes } = await deleteUnused(deps, [...new Set(rows.map((r) => r.sha256))]);
  // The live log of runs that ended long ago; what matters of it is in the diagnostics of their items.
  await deps.db.query(`DELETE FROM run_events e USING runs r WHERE r.id = e.run_id AND r.finished_at < now() - interval '30 days' AND e.kind NOT IN ('state', 'retry')`);
  return { expired: rows.length, files, bytes };
}
