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

  it('never resizes on dimension mismatch and reports it explicitly', async () => {
    const ref = await solidPng(100, 80);
    const cur = await solidPng(100, 81);
    const r = await compareImages(cur, ref);
    expect(r.dimensionsMatch).toBe(false);
    expect(r.current).toEqual({ width: 100, height: 81 });
    expect(r.reference).toEqual({ width: 100, height: 80 });
    expect(r.diffPng).toBeNull();
    expect(r.mismatchPct).toBe(100);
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
