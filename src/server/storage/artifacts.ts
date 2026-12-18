import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const SHA_RE = /^[0-9a-f]{64}$/;

export interface StoredArtifact {
  sha256: string;
  sizeBytes: number;
  /** true when the object already existed and nothing was written. */
  deduplicated: boolean;
}

/**
 * Content-addressed object store on the local filesystem.
 *
 *  - Objects are addressed by SHA-256 of their bytes: objects/ab/cd/<sha256>.
 *  - Writes go to tmp/<random> first, are fsynced, re-hashed, then renamed into place.
 *    A rename within one filesystem is atomic, so readers never see partial objects, and a crash
 *    leaves at most a stray file in tmp/ that startup cleanup removes.
 *  - Objects are never overwritten; an existing object with a matching hash is reused.
 */
export class ArtifactStore {
  private readonly objectsDir: string;
  private readonly tmpDir: string;

  constructor(root: string) {
    this.objectsDir = path.join(root, 'objects');
    this.tmpDir = path.join(root, 'tmp');
  }

  async init(): Promise<void> {
    await mkdir(this.objectsDir, { recursive: true });
    await mkdir(this.tmpDir, { recursive: true });
    // Interrupted writes from a previous process.
    for (const f of await readdir(this.tmpDir)) await rm(path.join(this.tmpDir, f), { force: true });
  }

  pathFor(sha256: string): string {
    if (!SHA_RE.test(sha256)) throw new Error(`invalid sha256: ${sha256}`);
    return path.join(this.objectsDir, sha256.slice(0, 2), sha256.slice(2, 4), sha256);
  }

  async put(bytes: Buffer): Promise<StoredArtifact> {
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const target = this.pathFor(sha256);
    if (await this.exists(sha256)) {
      return { sha256, sizeBytes: bytes.length, deduplicated: true };
    }
    await mkdir(path.dirname(target), { recursive: true });
    const tmp = path.join(this.tmpDir, `${randomUUID()}.part`);
    try {
      const handle = await open(tmp, 'wx');
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      const written = await readFile(tmp);
      if (createHash('sha256').update(written).digest('hex') !== sha256) {
        throw new Error('artifact write verification failed');
      }
      await rename(tmp, target);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
    return { sha256, sizeBytes: bytes.length, deduplicated: false };
  }

  async exists(sha256: string): Promise<boolean> {
    try {
      return (await stat(this.pathFor(sha256))).isFile();
    } catch {
      return false;
    }
  }

  /** Reads an object and verifies its hash. Throws on corruption. */
  /** Removes an object file. Callers remove the database row first, so nothing references the file. */
  async delete(sha256: string): Promise<void> {
    await rm(this.pathFor(sha256), { force: true });
  }

  async read(sha256: string): Promise<Buffer> {
    const bytes = await readFile(this.pathFor(sha256));
    if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
      throw new ArtifactCorruptError(sha256);
    }
    return bytes;
  }

  /** Re-hashes every object; returns the hashes that fail verification or are missing. */
  async verifyAll(expected: string[]): Promise<{ ok: number; corrupt: string[] }> {
    const corrupt: string[] = [];
    let ok = 0;
    for (const sha of expected) {
      try {
        await this.read(sha);
        ok++;
      } catch {
        corrupt.push(sha);
      }
    }
    return { ok, corrupt };
  }
}

export class ArtifactCorruptError extends Error {
  constructor(public readonly sha256: string) {
    super(`artifact ${sha256} is missing or fails hash verification`);
  }
}
