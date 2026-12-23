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
  /** Connected changed regions in image coordinates, largest first. */
  regions: Rect[];
  /** PNG of the diff, as large as both images together when their sizes differ. */
  diffPng: Buffer;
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

/** The top-left part of an image, without copying when only the height differs. */
function crop(img: Raw, width: number, height: number): Buffer {
  if (img.width === width) return img.data.subarray(0, width * height * 4);
  const out = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) img.data.copy(out, y * width * 4, y * img.width * 4, (y * img.width + width) * 4);
  return out;
}

/**
 * Compares two PNG images. Never resizes. Images of different sizes are lined up at the top left: the part both
 * have is compared pixel by pixel, and every pixel only one of them has counts as changed. The percentage, regions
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
  const pixelOpts = {
    threshold: opts.colorThreshold,
    includeAA: opts.includeAntialiasing,
    diffColor: opts.diffColor,
    alpha: 0.35,
  };

  // Raw statistics: pixelmatch with no exclusions.
  const a = crop(cur, sharedW, sharedH);
  const b = crop(ref, sharedW, sharedH);
  let sharedDiff = Buffer.alloc(sharedW * sharedH * 4);
  let rawMismatchPixels = pixelmatch(a, b, sharedDiff, sharedW, sharedH, pixelOpts);
  let mismatchPixels = rawMismatchPixels;
  if (opts.ignoreRegions.length > 0) {
    const maskedA = Buffer.from(a);
    const maskedB = Buffer.from(b);
    blankRegions(maskedA, sharedW, sharedH, opts.ignoreRegions);
    blankRegions(maskedB, sharedW, sharedH, opts.ignoreRegions);
    sharedDiff = Buffer.alloc(sharedW * sharedH * 4);
    mismatchPixels = pixelmatch(maskedA, maskedB, sharedDiff, sharedW, sharedH, pixelOpts);
  }

  // Build a change mask from the masked diff. Diff pixels are painted with diffColor at full
  // alpha only where they differ; pixelmatch greys out identical pixels, so this is unambiguous.
  const [dr, dg, db] = opts.diffColor;
  const mask = new Uint8Array(pixelCount);
  for (let y = 0, i = 0; y < sharedH; y++) {
    for (let x = 0; x < sharedW; x++, i += 4) {
      if (sharedDiff[i] === dr && sharedDiff[i + 1] === dg && sharedDiff[i + 2] === db) mask[y * width + x] = 1;
    }
  }

  let diff = sharedDiff;
  if (!dimensionsMatch) {
    diff = Buffer.alloc(pixelCount * 4);
    for (let y = 0; y < sharedH; y++) sharedDiff.copy(diff, y * width * 4, y * sharedW * 4, (y + 1) * sharedW * 4);
    const ignored = opts.ignoreRegions.map((r) => ({
      x0: Math.floor(r.x), y0: Math.floor(r.y), x1: Math.ceil(r.x + r.width), y1: Math.ceil(r.y + r.height),
    }));
    for (let y = 0; y < height; y++) {
      for (let x = y < sharedH ? sharedW : 0; x < width; x++) {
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

  return {
    dimensionsMatch,
    current: { width: cur.width, height: cur.height },
    reference: { width: ref.width, height: ref.height },
    mismatchPixels,
    mismatchPct: pixelCount === 0 ? 0 : (mismatchPixels / pixelCount) * 100,
    rawMismatchPixels,
    regions: findChangedRegions(mask, width, height),
    diffPng: await sharp(diff, { raw: { width, height, channels: 4 } }).png().toBuffer(),
    comparison: opts,
  };
}
