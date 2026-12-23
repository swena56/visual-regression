import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { compareImages } from '../src/server/compare/compare.js';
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
