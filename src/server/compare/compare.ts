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
  mismatchPct: number;
  /** Differing pixels counting ignored regions too; equals mismatchPixels when no regions are ignored. */
  rawMismatchPixels: number;
  /** Connected changed regions in image coordinates, largest first. */
  regions: Rect[];
  /** PNG of the diff, or null when dimensions differ (no diff is drawn across a size mismatch). */
  diffPng: Buffer | null;
  comparison: ComparisonOptions;
}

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

function blankRegions(buf: Buffer, width: number, height: number, regions: Rect[]): void {
  for (const r of regions) {
    const x0 = Math.max(0, Math.floor(r.x));
    const y0 = Math.max(0, Math.floor(r.y));
    const x1 = Math.min(width, Math.ceil(r.x + r.width));
    const y1 = Math.min(height, Math.ceil(r.y + r.height));
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * width + x) * 4;
        buf[i] = 0;
        buf[i + 1] = 0;
        buf[i + 2] = 0;
        buf[i + 3] = 255;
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
 * Compares two PNG images. Never resizes: a dimension mismatch is reported as such and no
 * pixel comparison is attempted.
 */
export async function compareImages(
  currentPng: Buffer,
  referencePng: Buffer,
  options: Partial<ComparisonOptions> = {},
): Promise<CompareResult> {
  const opts: ComparisonOptions = { ...DEFAULT_COMPARISON, ...options };
  const [cur, ref] = await Promise.all([decode(currentPng), decode(referencePng)]);
  const current = { width: cur.width, height: cur.height };
  const reference = { width: ref.width, height: ref.height };

  if (cur.width !== ref.width || cur.height !== ref.height) {
    return {
      dimensionsMatch: false,
      current,
      reference,
      mismatchPixels: cur.width * cur.height,
      mismatchPct: 100,
      rawMismatchPixels: cur.width * cur.height,
      regions: [],
      diffPng: null,
      comparison: opts,
    };
  }

  const { width, height } = cur;
  const pixelCount = width * height;
  const pixelOpts = {
    threshold: opts.colorThreshold,
    includeAA: opts.includeAntialiasing,
    diffColor: opts.diffColor,
    alpha: 0.35,
  };

  // Raw statistics: pixelmatch with no exclusions.
  const diffBuf = Buffer.alloc(width * height * 4);
  const rawMismatch = pixelmatch(cur.data, ref.data, diffBuf, width, height, pixelOpts);

  let mismatchPixels = rawMismatch;
  let maskedDiff = diffBuf;
  if (opts.ignoreRegions.length > 0) {
    const a = Buffer.from(cur.data);
    const b = Buffer.from(ref.data);
    blankRegions(a, width, height, opts.ignoreRegions);
    blankRegions(b, width, height, opts.ignoreRegions);
    maskedDiff = Buffer.alloc(width * height * 4);
    mismatchPixels = pixelmatch(a, b, maskedDiff, width, height, pixelOpts);
  }

  // Build a change mask from the masked diff. Diff pixels are painted with diffColor at full
  // alpha only where they differ; pixelmatch greys out identical pixels, so this is unambiguous.
  const [dr, dg, db] = opts.diffColor;
  const mask = new Uint8Array(pixelCount);
  for (let p = 0, i = 0; p < pixelCount; p++, i += 4) {
    if (maskedDiff[i] === dr && maskedDiff[i + 1] === dg && maskedDiff[i + 2] === db) mask[p] = 1;
  }

  const diffPng = await sharp(maskedDiff, { raw: { width, height, channels: 4 } }).png().toBuffer();

  return {
    dimensionsMatch: true,
    current,
    reference,
    mismatchPixels,
    mismatchPct: pixelCount === 0 ? 0 : (mismatchPixels / pixelCount) * 100,
    rawMismatchPixels: rawMismatch,
    regions: findChangedRegions(mask, width, height),
    diffPng,
    comparison: opts,
  };
}
