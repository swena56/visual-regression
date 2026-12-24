import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { compareImages, type Rect } from '../src/server/compare/compare.js';
import { editPng, fillRect, solidPng } from './helpers/images.js';

describe('image comparison', () => {
  it('reports zero differences for identical images', async () => {
    const a = await solidPng(100, 80, [240, 240, 240]);
    const r = await compareImages(a, a);
    expect(r.dimensionsMatch).toBe(true);
    expect(r.mismatchPixels).toBe(0);
    expect(r.mismatchPct).toBe(0);
    expect(r.regions).toEqual([]);
  });

  it('counts exactly the changed pixels and locates the changed region', async () => {
    const ref = await solidPng(100, 80, [255, 255, 255]);
    const cur = await editPng(ref, fillRect(20, 30, 10, 5));
    const r = await compareImages(cur, ref);
    expect(r.mismatchPixels).toBe(50);
    expect(r.mismatchPct).toBeCloseTo((50 / 8000) * 100, 6);
    expect(r.regions).toHaveLength(1);
    const reg = r.regions[0];
    expect(reg.x).toBeLessThanOrEqual(20);
    expect(reg.y).toBeLessThanOrEqual(30);
    expect(reg.x + reg.width).toBeGreaterThanOrEqual(30);
    expect(reg.y + reg.height).toBeGreaterThanOrEqual(35);
    expect(r.diffPng).not.toBeNull();
  });

  it('separates disjoint changes into distinct connected regions', async () => {
    const ref = await solidPng(200, 200, [255, 255, 255]);
    const cur = await editPng(ref, (d, w, h) => { fillRect(5, 5, 4, 4)(d, w, h); fillRect(150, 150, 8, 8)(d, w, h); });
    const r = await compareImages(cur, ref);
    expect(r.regions).toHaveLength(2);
  });

  it('never resizes: a taller page counts only the added rows, and still reports the size change', async () => {
    const ref = await solidPng(100, 80);
    const cur = await solidPng(100, 96);
    const r = await compareImages(cur, ref);
    expect(r.dimensionsMatch).toBe(false);
    expect(r.current).toEqual({ width: 100, height: 96 });
    expect(r.reference).toEqual({ width: 100, height: 80 });
    expect(r.mismatchPixels).toBe(1600);
    expect(r.mismatchPct).toBeCloseTo((1600 / 9600) * 100, 6);
    expect(r.regions).toEqual([{ x: 0, y: 80, width: 100, height: 16 }]);
  });

  it('counts removed rows too, and keeps changes in the shared part separate', async () => {
    const ref = await solidPng(100, 96);
    const cur = await editPng(await solidPng(100, 80), fillRect(16, 16, 8, 8));
    const r = await compareImages(cur, ref);
    expect(r.mismatchPixels).toBe(1600 + 64);
    expect(r.regions).toEqual([{ x: 0, y: 80, width: 100, height: 16 }, { x: 16, y: 16, width: 8, height: 8 }]);
  });

  it('handles one image being wider and the other taller', async () => {
    const r = await compareImages(await solidPng(120, 80), await solidPng(100, 96));
    expect(r.mismatchPixels).toBe(20 * 80 + 100 * 16);
    const { data, info } = await sharp(r.diffPng).raw().toBuffer({ resolveWithObject: true });
    expect([info.width, info.height]).toEqual([120, 96]);
    const pixel = (x: number, y: number) => [...data.subarray((y * 120 + x) * 4, (y * 120 + x) * 4 + 4)];
    expect(pixel(110, 90)).toEqual([0, 0, 0, 0]); // in neither image
    expect(pixel(110, 10)).toEqual([255, 102, 102, 255]); // only in the current image
    expect(pixel(10, 90)).toEqual([255, 102, 102, 255]); // only in the reference
  });

  describe('content inserted or removed above other content', () => {
    /** A page made of 16px rows, each with its own colour, so a shift is unmistakable. */
    const page = async (rows: number[]) => editPng(await solidPng(100, rows.length * 16), (d) => {
      rows.forEach((v, r) => { for (let i = r * 16 * 400; i < (r + 1) * 16 * 400; i += 4) { d[i] = (v * 70) % 256; d[i + 1] = (v * 120) % 256; d[i + 2] = (v * 190) % 256; } });
    });

    it('marks only the inserted rows', async () => {
      const r = await compareImages(await page([1, 9, 2, 3, 4, 5]), await page([1, 2, 3, 4, 5]));
      expect(r.alignment).toEqual({ y: 16, height: 16, kind: 'added' });
      expect(r.regions).toEqual([{ x: 0, y: 16, width: 100, height: 16 }]);
      expect(r.mismatchPixels).toBe(1600);
      expect(r.dimensionsMatch).toBe(false);
    });

    it('marks only the removed rows, including at the very top', async () => {
      const middle = await compareImages(await page([1, 2, 4, 5]), await page([1, 2, 3, 4, 5]));
      expect(middle.alignment).toEqual({ y: 32, height: 16, kind: 'removed' });
      expect(middle.mismatchPixels).toBe(1600);
      const top = await compareImages(await page([2, 3, 4]), await page([1, 2, 3, 4]));
      expect(top.alignment).toEqual({ y: 0, height: 16, kind: 'removed' });
      expect(top.mismatchPixels).toBe(1600);
    });

    it('still finds a real change in the content that moved', async () => {
      const cur = await editPng(await page([1, 9, 2, 3, 4, 5]), fillRect(16, 72, 8, 8));
      const r = await compareImages(cur, await page([1, 2, 3, 4, 5]));
      expect(r.mismatchPixels).toBe(1600 + 64);
      expect(r.regions).toEqual([{ x: 0, y: 16, width: 100, height: 16 }, { x: 16, y: 72, width: 8, height: 8 }]);
    });

    it('lines up the tops when no split is clearly better', async () => {
      expect((await compareImages(await page([1, 2, 3, 4]), await page([1, 2, 3]))).alignment).toBeNull();
      const unrelated = await compareImages(await page([6, 7, 8, 9]), await page([1, 2, 3]));
      expect(unrelated.alignment).toBeNull();
      expect(unrelated.mismatchPct).toBe(100);
    });

    it('applies an ignored region to the place it covers in either image', async () => {
      const ignoreRegions = [{ x: 16, y: 64, width: 8, height: 16 }]; // row 3 of the moved content in the current image
      const cur = await editPng(await page([1, 9, 2, 3, 4, 5]), fillRect(16, 64, 8, 8));
      const r = await compareImages(cur, await page([1, 2, 3, 4, 5]), { ignoreRegions });
      expect(r.alignment).toEqual({ y: 16, height: 16, kind: 'added' });
      expect(r.mismatchPixels).toBe(1600);
    });
  });

  it('does not count added rows inside an ignored region', async () => {
    const r = await compareImages(await solidPng(100, 96), await solidPng(100, 80), { ignoreRegions: [{ x: 0, y: 80, width: 50, height: 16 }] });
    expect(r.mismatchPixels).toBe(800);
    expect(r.rawMismatchPixels).toBe(1600);
    expect(r.dimensionsMatch).toBe(false);
  });

  it('excludes ignored regions from the counted difference but keeps raw statistics', async () => {
    const ref = await solidPng(100, 80, [255, 255, 255]);
    const cur = await editPng(ref, fillRect(20, 30, 10, 5));
    const r = await compareImages(cur, ref, { ignoreRegions: [{ x: 15, y: 25, width: 20, height: 15 }] });
    expect(r.mismatchPixels).toBe(0);
    expect(r.rawMismatchPixels).toBe(50);
    expect(r.comparison.ignoreRegions).toHaveLength(1);
  });

  it('records the exact comparison configuration used', async () => {
    const a = await solidPng(10, 10);
    const r = await compareImages(a, a, { colorThreshold: 0.25, maxMismatchPct: 1 } as never);
    expect(r.comparison.colorThreshold).toBe(0.25);
  });
});

describe('change signature', () => {
  const W = 400, H = 300;
  const paint = (png: Buffer, r: Rect, rgb: [number, number, number]) => editPng(png, (data, width) => {
    for (let y = r.y; y < r.y + r.height; y++) for (let x = r.x; x < r.x + r.width; x++) data.set(rgb, (y * width + x) * 4);
  });
  const page = async (footer: [number, number, number]) => paint(await solidPng(W, H, [255, 255, 255]), { x: 0, y: 200, width: W, height: 40 }, footer);
  const signature = async (footer: [number, number, number], change: Rect, color: [number, number, number]) => {
    const before = await page(footer);
    return (await compareImages(await paint(before, change, color), before)).signature;
  };

  it('is the same for one change on different pages, also at another height', async () => {
    const a = await signature([10, 10, 10], { x: 20, y: 16, width: 100, height: 30 }, [255, 0, 0]);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(await signature([90, 200, 10], { x: 20, y: 16, width: 100, height: 30 }, [255, 0, 0])).toBe(a);
    expect(await signature([10, 10, 10], { x: 20, y: 99, width: 100, height: 30 }, [255, 0, 0])).toBe(a);
  });

  it('differs when the new look, the old look or the size of the change differs, and is absent without a change', async () => {
    const change = { x: 20, y: 16, width: 100, height: 30 };
    const a = await signature([10, 10, 10], change, [255, 0, 0]);
    expect(await signature([10, 10, 10], change, [250, 0, 0])).not.toBe(a);
    expect(await signature([10, 10, 10], { ...change, width: 101 }, [255, 0, 0])).not.toBe(a);
    expect(await signature([10, 10, 10], { ...change, y: 205 }, [255, 0, 0])).not.toBe(a); // Over the footer: another "before".
    const same = await page([0, 0, 0]);
    expect((await compareImages(same, same)).signature).toBeNull();
  });

  it('covers content that was added and made the page longer', async () => {
    const taller = async (color: [number, number, number]) => (await compareImages(await solidPng(W, H + 50, color), await solidPng(W, H, [255, 255, 255]))).signature;
    expect(await taller([255, 255, 255])).toBe(await taller([255, 255, 255]));
    expect(await taller([255, 255, 255])).not.toBe(await taller([0, 0, 255]));
  });
});
