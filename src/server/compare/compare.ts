import { createHash } from 'node:crypto';
import pixelmatch from 'pixelmatch';
import sharp from 'sharp';

export interface ComparisonOptions {
  /** Per-pixel color distance threshold, 0..1 (pixelmatch semantics). Lower is stricter. */
  colorThreshold: number;
  /** Count anti-aliased pixels as differences. Default false. */
  includeAntialiasing: boolean;
  /** Rectangles (in image pixels) excluded from the comparison in BOTH images. */
  ignoreRegions: Rect[];
  /** RGB color used for differing pixels in the diff image. */
  diffColor: [number, number, number];
}

export const DEFAULT_COMPARISON: ComparisonOptions = {
  colorThreshold: 0.1,
  includeAntialiasing: false,
  ignoreRegions: [],
  diffColor: [255, 0, 0],
};

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CompareResult {
  dimensionsMatch: boolean;
  current: { width: number; height: number };
  reference: { width: number; height: number };
  /** Differing pixels after ignored regions are excluded. */
  mismatchPixels: number;
  /** Share of the canvas that holds both images. */
  mismatchPct: number;
  /** Differing pixels counting ignored regions too; equals mismatchPixels when no regions are ignored. */
  rawMismatchPixels: number;
  /** Connected changed regions in canvas coordinates, largest first. */
  regions: Rect[];
  /** PNG of the diff, as large as both images together when their sizes differ. */
  diffPng: Buffer;
  /**
   * Set when content was found to be inserted or removed above other content. `y` and `height` are canvas rows that
   * only one image has; the other image continues below them. Null when the images are simply lined up at the top.
   */
  alignment: Alignment | null;
  /**
   * Equal for two comparisons that show the same change, wherever on the page it is (see changeSignature). Null when
   * nothing changed or there are too many regions to tell.
   */
  signature: string | null;
  comparison: ComparisonOptions;
}

export interface Alignment { y: number; height: number; kind: 'added' | 'removed' }

const CELL = 8;
const MAX_REGIONS = 50;

interface Raw {
  data: Buffer;
  width: number;
  height: number;
}

async function decode(png: Buffer): Promise<Raw> {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

/** Blanks a row span in both images wherever an ignored region covers the row in either of them. */
function blankIgnored(a: Buffer, b: Buffer, width: number, height: number, regions: Rect[], rowsOf: (y: number) => number[]): void {
  for (let y = 0; y < height; y++) {
    const rows = rowsOf(y);
    for (const r of regions) {
      if (!rows.some((row) => row >= Math.floor(r.y) && row < Math.ceil(r.y + r.height))) continue;
      const x0 = Math.max(0, Math.floor(r.x));
      const x1 = Math.min(width, Math.ceil(r.x + r.width));
      for (let x = x0, i = (y * width + x0) * 4; x < x1; x++, i += 4) {
        a.writeUInt32BE(0x000000ff, i);
        b.writeUInt32BE(0x000000ff, i);
      }
    }
  }
}

/**
 * Finds 4-connected groups of changed pixels. Works on an 8px cell grid so large diffs stay cheap,
 * then reports each group's bounding box in image pixels.
 */
export function findChangedRegions(mask: Uint8Array, width: number, height: number): Rect[] {
  const cols = Math.ceil(width / CELL);
  const rows = Math.ceil(height / CELL);
  const grid = new Uint8Array(cols * rows);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (mask[y * width + x]) grid[Math.floor(y / CELL) * cols + Math.floor(x / CELL)] = 1;
    }
  }
  const seen = new Uint8Array(grid.length);
  const regions: Rect[] = [];
  for (let start = 0; start < grid.length; start++) {
    if (!grid[start] || seen[start]) continue;
    let minC = Infinity, minR = Infinity, maxC = -1, maxR = -1;
    const stack = [start];
    seen[start] = 1;
    while (stack.length) {
      const idx = stack.pop()!;
      const c = idx % cols;
      const r = Math.floor(idx / cols);
      minC = Math.min(minC, c); maxC = Math.max(maxC, c);
      minR = Math.min(minR, r); maxR = Math.max(maxR, r);
      const neighbours = [
        c > 0 ? idx - 1 : -1,
        c < cols - 1 ? idx + 1 : -1,
        r > 0 ? idx - cols : -1,
        r < rows - 1 ? idx + cols : -1,
      ];
      for (const n of neighbours) {
        if (n >= 0 && grid[n] && !seen[n]) {
          seen[n] = 1;
          stack.push(n);
        }
      }
    }
    const x = minC * CELL;
    const y = minR * CELL;
    regions.push({
      x,
      y,
      width: Math.min(width, (maxC + 1) * CELL) - x,
      height: Math.min(height, (maxR + 1) * CELL) - y,
    });
  }
  regions.sort((a, b) => b.width * b.height - a.width * a.height);
  return regions.slice(0, MAX_REGIONS);
}

/**
 * A fingerprint of a change: for every region, which pixels changed and their colours before and after, relative to
 * the region's own corner. The header of ten pages changing the same way gives one signature, also when it sits at
 * another height. Any difference in the changed pixels gives another. Pixels that did not count as changed are left out.
 */
function changeSignature(mask: Uint8Array, width: number, regions: Rect[], sizes: string, before: Buffer, after: Buffer): string | null {
  // At the limit some regions may be missing from the list, and a partial signature could match a different change.
  if (!regions.length || regions.length >= MAX_REGIONS) return null;
  const parts = regions.map((r) => {
    let x0 = Infinity, y0 = Infinity, x1 = -1;
    for (let y = r.y; y < r.y + r.height; y++) {
      for (let x = r.x; x < r.x + r.width; x++) {
        if (!mask[y * width + x]) continue;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y);
      }
    }
    const hash = createHash('sha256');
    const row = Buffer.alloc((x1 - x0 + 1) * 12);
    for (let y = y0; y < r.y + r.height; y++) {
      let n = 0;
      for (let x = x0; x <= x1; x++) {
        const i = y * width + x;
        if (!mask[i]) continue;
        row.writeUInt32LE(x - x0, n);
        before.copy(row, n + 4, i * 4, i * 4 + 4);
        after.copy(row, n + 8, i * 4, i * 4 + 4);
        n += 12;
      }
      if (n) hash.update(`${y - y0}:`).update(row.subarray(0, n));
    }
    return hash.digest('hex');
  });
  return createHash('sha256').update([sizes, ...parts.sort()].join()).digest('hex');
}

/** The part of an image that is compared: `height` rows, skipping `gap` rows from row `split` on. */
function sharedPart(img: Raw, width: number, height: number, split: number, gap: number): Buffer {
  if (img.width === width && (gap === 0 || split >= height)) return img.data.subarray(0, width * height * 4);
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const from = (y < split ? y : y + gap) * img.width * 4;
    img.data.copy(out, y * width * 4, from, from + width * 4);
  }
  return out;
}

/** A split is used only when it removes at least this share of the mismatch left by lining up the tops. */
const MIN_SPLIT_GAIN = 0.5;

/**
 * Finds the row where content was inserted into (or removed from) a page, given its longer and shorter image.
 * For each candidate row, the rows above are matched directly and the rows below shifted by the height difference;
 * the row with the least mismatch wins. The last candidate is plain top alignment, which is also the answer
 * (the shorter image's height) when no split is clearly better. It recognises one insertion, not several.
 */
function findSplit(long: Raw, short: Raw, colorThreshold: number, ignore: Rect[]): number {
  const { width, height } = short;
  const gap = long.height - height;
  const tolerance = colorThreshold * 255;
  const l = long.data, s = short.data;
  const ignored = (x: number, rowA: number, rowB: number) => ignore.some((r) => x >= Math.floor(r.x) && x < Math.ceil(r.x + r.width)
    && ((rowA >= Math.floor(r.y) && rowA < Math.ceil(r.y + r.height)) || (rowB >= Math.floor(r.y) && rowB < Math.ceil(r.y + r.height))));
  const rowMismatch = (longRow: number, shortRow: number) => {
    const from = shortRow * width * 4, fromLong = longRow * width * 4;
    // Most rows are identical in one of the two alignments; a native compare settles those at once.
    if (s.compare(l, fromLong, fromLong + width * 4, from, from + width * 4) === 0) return 0;
    let n = 0;
    for (let x = 0, i = from, k = fromLong; x < width; x++, i += 4, k += 4) {
      if (Math.abs(l[k] - s[i]) <= tolerance && Math.abs(l[k + 1] - s[i + 1]) <= tolerance && Math.abs(l[k + 2] - s[i + 2]) <= tolerance) continue;
      if (ignore.length && ignored(x, longRow, shortRow)) continue;
      n++;
    }
    return n;
  };

  // Walk the split up from the bottom: each step moves one row from "matched directly" to "matched shifted".
  let direct = 0;
  const directRows = new Uint32Array(height);
  for (let y = 0; y < height; y++) direct += directRows[y] = rowMismatch(y, y);
  let cost = direct, best = direct, split = height;
  for (let y = height - 1; y >= 0; y--) {
    cost += rowMismatch(y + gap, y) - directRows[y];
    if (cost < best) { best = cost; split = y; }
  }
  return best <= direct * (1 - MIN_SPLIT_GAIN) ? split : height;
}

/**
 * Compares two PNG images. Never resizes. Images of different sizes are lined up at the top left, and when only the
 * height differs, also below the place where content was inserted or removed (see findSplit and `alignment`). The part
 * both have is compared pixel by pixel, and every pixel only one of them has counts as changed. The percentage, regions
 * and diff image then cover a canvas large enough for both. `dimensionsMatch` stays false, so callers can still
 * treat any size change as a change.
 */
export async function compareImages(
  currentPng: Buffer,
  referencePng: Buffer,
  options: Partial<ComparisonOptions> = {},
): Promise<CompareResult> {
  const opts: ComparisonOptions = { ...DEFAULT_COMPARISON, ...options };
  const [cur, ref] = await Promise.all([decode(currentPng), decode(referencePng)]);
  const dimensionsMatch = cur.width === ref.width && cur.height === ref.height;
  const width = Math.max(cur.width, ref.width);
  const height = Math.max(cur.height, ref.height);
  const sharedW = Math.min(cur.width, ref.width);
  const sharedH = Math.min(cur.height, ref.height);
  const pixelCount = width * height;
  // Canvas rows [split, split + gap) exist in only one image; shared rows from `split` on sit below them.
  const gap = height - sharedH;
  const curIsLong = cur.height > ref.height;
  const split = gap > 0 && cur.width === ref.width
    ? findSplit(curIsLong ? cur : ref, curIsLong ? ref : cur, opts.colorThreshold, opts.ignoreRegions)
    : sharedH;
  const canvasRow = (y: number) => (y < split ? y : y + gap);
  const pixelOpts = {
    threshold: opts.colorThreshold,
    includeAA: opts.includeAntialiasing,
    diffColor: opts.diffColor,
    alpha: 0.35,
  };

  // Raw statistics: pixelmatch with no exclusions.
  const a = sharedPart(cur, sharedW, sharedH, split, curIsLong ? gap : 0);
  const b = sharedPart(ref, sharedW, sharedH, split, curIsLong ? 0 : gap);
  let sharedDiff = Buffer.alloc(sharedW * sharedH * 4);
  let rawMismatchPixels = pixelmatch(a, b, sharedDiff, sharedW, sharedH, pixelOpts);
  let mismatchPixels = rawMismatchPixels;
  if (opts.ignoreRegions.length > 0) {
    const maskedA = Buffer.from(a);
    const maskedB = Buffer.from(b);
    blankIgnored(maskedA, maskedB, sharedW, sharedH, opts.ignoreRegions, (y) => [y, canvasRow(y)]);
    sharedDiff = Buffer.alloc(sharedW * sharedH * 4);
    mismatchPixels = pixelmatch(maskedA, maskedB, sharedDiff, sharedW, sharedH, pixelOpts);
  }

  // Build a change mask from the masked diff. Diff pixels are painted with diffColor at full
  // alpha only where they differ; pixelmatch greys out identical pixels, so this is unambiguous.
  const [dr, dg, db] = opts.diffColor;
  const mask = new Uint8Array(pixelCount);
  for (let y = 0, i = 0; y < sharedH; y++) {
    for (let x = 0; x < sharedW; x++, i += 4) {
      if (sharedDiff[i] === dr && sharedDiff[i + 1] === dg && sharedDiff[i + 2] === db) mask[canvasRow(y) * width + x] = 1;
    }
  }

  let diff = sharedDiff;
  if (!dimensionsMatch) {
    diff = Buffer.alloc(pixelCount * 4);
    for (let y = 0; y < sharedH; y++) sharedDiff.copy(diff, canvasRow(y) * width * 4, y * sharedW * 4, (y + 1) * sharedW * 4);
    const ignored = opts.ignoreRegions.map((r) => ({
      x0: Math.floor(r.x), y0: Math.floor(r.y), x1: Math.ceil(r.x + r.width), y1: Math.ceil(r.y + r.height),
    }));
    for (let y = 0; y < height; y++) {
      const shared = y < split || y >= split + gap;
      for (let x = shared ? sharedW : 0; x < width; x++) {
        const src = x < cur.width && y < cur.height ? cur : x < ref.width && y < ref.height ? ref : null;
        // One image is wider and the other taller: this corner is in neither, so it stays transparent.
        if (!src) continue;
        rawMismatchPixels++;
        const skip = ignored.some((r) => x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1);
        // Tinted rather than solid, so the added or removed content can still be made out.
        const s = (y * src.width + x) * 4;
        const o = (y * width + x) * 4;
        const grey = src.data[s] * 0.299 + src.data[s + 1] * 0.587 + src.data[s + 2] * 0.114;
        for (let ch = 0; ch < 3; ch++) diff[o + ch] = skip ? 0 : Math.round(opts.diffColor[ch] * 0.6 + grey * 0.4);
        diff[o + 3] = 255;
        if (skip) continue;
        mismatchPixels++;
        mask[y * width + x] = 1;
      }
    }
  }

  // Both images laid out on the canvas; rows and columns an image does not have stay empty.
  const onCanvas = (img: Raw, isLong: boolean) => {
    if (img.width === width && img.height === height) return img.data;
    const out = Buffer.alloc(pixelCount * 4);
    for (let y = 0; y < img.height; y++) img.data.copy(out, (isLong ? y : canvasRow(y)) * width * 4, y * img.width * 4, (y + 1) * img.width * 4);
    return out;
  };
  const regions = findChangedRegions(mask, width, height);

  return {
    dimensionsMatch,
    current: { width: cur.width, height: cur.height },
    reference: { width: ref.width, height: ref.height },
    mismatchPixels,
    mismatchPct: pixelCount === 0 ? 0 : (mismatchPixels / pixelCount) * 100,
    rawMismatchPixels,
    regions,
    signature: regions.length
      ? changeSignature(mask, width, regions, `${cur.width - ref.width}x${cur.height - ref.height}`, onCanvas(ref, !curIsLong), onCanvas(cur, curIsLong))
      : null,
    diffPng: await sharp(diff, { raw: { width, height, channels: 4 } }).png().toBuffer(),
    alignment: split < sharedH ? { y: split, height: gap, kind: curIsLong ? 'added' : 'removed' } : null,
    comparison: opts,
  };
}
