import { mkdtemp, rm, writeFile, mkdir, readdir, stat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArtifactCorruptError, ArtifactStore } from '../src/server/storage/artifacts.js';

let root: string;
let store: ArtifactStore;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'vr-art-'));
  store = new ArtifactStore(root);
  await store.init();
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...await listFiles(p)); else out.push(p);
  }
  return out;
}

describe('content-addressed artifact store', () => {
  it('stores by SHA-256 and round-trips bytes', async () => {
    const bytes = Buffer.from('hello screenshot');
    const put = await store.put(bytes);
    expect(put.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(put.deduplicated).toBe(false);
    expect((await store.read(put.sha256)).equals(bytes)).toBe(true);
  });

  it('deduplicates identical content without rewriting it', async () => {
    const bytes = Buffer.from('same bytes');
    const first = await store.put(bytes);
    const before = (await stat(store.pathFor(first.sha256))).mtimeMs;
    const second = await store.put(bytes);
    expect(second.sha256).toBe(first.sha256);
    expect(second.deduplicated).toBe(true);
    expect((await stat(store.pathFor(first.sha256))).mtimeMs).toBe(before);
  });

  it('detects tampered objects on read', async () => {
    const put = await store.put(Buffer.from('original'));
    await writeFile(store.pathFor(put.sha256), 'tampered');
    await expect(store.read(put.sha256)).rejects.toBeInstanceOf(ArtifactCorruptError);
    const v = await store.verifyAll([put.sha256]);
    expect(v.corrupt).toEqual([put.sha256]);
  });

  it('leaves no temporary files after a successful write', async () => {
    await store.put(Buffer.from('clean write'));
    expect(await readdir(path.join(root, 'tmp'))).toEqual([]);
  });

  it('removes interrupted-write leftovers on startup and never exposes partial objects', async () => {
    // Simulate a crash mid-write: a partial file exists only in tmp/.
    await mkdir(path.join(root, 'tmp'), { recursive: true });
    await writeFile(path.join(root, 'tmp', 'crashed.part'), 'partial');
    await store.init();
    expect(await readdir(path.join(root, 'tmp'))).toEqual([]);
    const objects = await listFiles(path.join(root, 'objects')).catch(() => []);
    expect(objects).toEqual([]);
  });

  it('rejects malformed hashes so paths cannot escape the store', async () => {
    expect(() => store.pathFor('../../etc/passwd')).toThrow();
    await expect(readFile(store.pathFor('a'.repeat(64)))).rejects.toThrow();
  });

  it('deletes cached thumbnails with the object, and prunes thumbnails left without one', async () => {
    const sharp = (await import('sharp')).default;
    const png = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#336699' } }).png().toBuffer();
    const kept = await store.put(png);
    const png2 = await sharp({ create: { width: 40, height: 20, channels: 3, background: '#993366' } }).png().toBuffer();
    const gone = await store.put(png2);
    await store.readThumb(kept.sha256, 16);
    await store.readThumb(gone.sha256, 16);
    await store.readThumb(gone.sha256, 32);
    await store.delete(gone.sha256);
    const thumbs = (await listFiles(path.join(root, 'thumbs'))).map((f) => path.basename(f));
    expect(thumbs).toEqual([`${kept.sha256}.webp`]);

    // An orphan from before delete cleaned up thumbnails.
    const orphan = path.join(root, 'thumbs', '16', `${'f'.repeat(64)}.webp`);
    await writeFile(orphan, 'x');
    expect(await store.pruneThumbs()).toBe(1);
    expect((await listFiles(path.join(root, 'thumbs'))).map((f) => path.basename(f))).toEqual([`${kept.sha256}.webp`]);
  });
});
