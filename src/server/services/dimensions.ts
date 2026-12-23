import { open } from 'node:fs/promises';
import type { Db } from '../db/index.js';
import type { ArtifactStore } from '../storage/artifacts.js';

/** Width and height from a PNG header (IHDR), so captures without a comparison still record their size. */
export function pngSize(png: Buffer): { width: number; height: number } | null {
  if (png.length < 24 || png.readUInt32BE(12) !== 0x49484452) return null; // 'IHDR'
  return { width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

async function readHeader(store: ArtifactStore, sha256: string): Promise<Buffer | null> {
  try {
    const fh = await open(store.pathFor(sha256), 'r');
    try {
      const buf = Buffer.alloc(24);
      const { bytesRead } = await fh.read(buf, 0, 24, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  } catch {
    return null;
  }
}

/**
 * Fills in width and height for captures stored before every capture recorded its size. Reads only the
 * 24-byte PNG header of each image. Safe to run repeatedly; returns how many rows were updated.
 */
export async function backfillCaptureDimensions(db: Db, store: ArtifactStore, batchSize = 500): Promise<number> {
  let updated = 0;
  const unreadable = new Set<string>();
  for (;;) {
    const rows = (await db.query<{ id: string; current_sha256: string }>(
      `SELECT id, current_sha256 FROM captures
        WHERE current_sha256 IS NOT NULL AND (width IS NULL OR height IS NULL) AND NOT (id = ANY($2::uuid[]))
        ORDER BY created_at LIMIT $1`,
      [batchSize, [...unreadable]],
    )).rows;
    if (!rows.length) return updated;
    for (const r of rows) {
      const header = await readHeader(store, r.current_sha256);
      const size = header ? pngSize(header) : null;
      if (!size) { unreadable.add(r.id); continue; }
      await db.query('UPDATE captures SET width = $2, height = $3 WHERE id = $1 AND (width IS NULL OR height IS NULL)', [r.id, size.width, size.height]);
      updated++;
    }
  }
}
