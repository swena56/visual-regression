import { describe, expect, it } from 'vitest';
import { captureStable, DEFAULT_STABILITY } from '../src/server/capture/stability.js';
import { editPng, fillRect, solidPng } from './helpers/images.js';

const noSleep = async () => undefined;

function sequence(frames: Buffer[]) {
  let i = 0;
  return async () => {
    if (i >= frames.length) throw new Error('test ran out of frames');
    return frames[i++];
  };
}

describe('stability engine', () => {
  it('accepts a capture whose consecutive frames are identical', async () => {
    const f = await solidPng(50, 50, [10, 20, 30]);
    const report = await captureStable(async () => undefined, sequence([f, f, f]), DEFAULT_STABILITY, noSleep);
    expect(report.stable).toBe(true);
    expect(report.attempts).toBe(1);
    expect(report.pairs).toHaveLength(2);
  });

  it('retries after a transient change and accepts once frames settle', async () => {
    const a = await solidPng(50, 50, [255, 255, 255]);
    const b = await editPng(a, fillRect(1, 1, 5, 5));
    // Attempt 1 = [a, b, b] (fails); attempt 2 = [b, b, b] (settles).
    const report = await captureStable(async () => undefined, sequence([a, b, b, b, b, b]), DEFAULT_STABILITY, noSleep);
    expect(report.stable).toBe(true);
    expect(report.attempts).toBe(2);
  });

  it('classifies continuously changing content as unstable after bounded attempts', async () => {
    const a = await solidPng(50, 50, [255, 255, 255]);
    const b = await editPng(a, fillRect(10, 10, 6, 6));
    const frames = [a, b, a, b, a, b, a, b, a];
    const report = await captureStable(async () => undefined, sequence(frames), DEFAULT_STABILITY, noSleep);
    expect(report.stable).toBe(false);
    expect(report.attempts).toBe(DEFAULT_STABILITY.maxAttempts);
    expect(report.reason).toMatch(/Did not stabilize/);
    expect(report.changingRegions.length).toBeGreaterThan(0);
  });

  it('never relaxes the configured threshold to pass a capture', async () => {
    const a = await solidPng(50, 50, [255, 255, 255]);
    const b = await editPng(a, fillRect(0, 0, 2, 2));
    const report = await captureStable(async () => undefined, sequence([a, b, a, b, a, b, a, b, a]), DEFAULT_STABILITY, noSleep);
    expect(report.stable).toBe(false);
    expect(report.policy.maxFramePairDiffPct).toBe(0);
  });

  it('treats a size change between frames as instability, not as a visual match', async () => {
    const a = await solidPng(50, 50);
    const b = await solidPng(50, 51);
    const report = await captureStable(async () => undefined, sequence([a, b, a, b, a, b, a, b, a]), DEFAULT_STABILITY, noSleep);
    expect(report.stable).toBe(false);
    expect(report.pairs.some((p) => !p.dimensionsMatch)).toBe(true);
  });

  it('runs readiness preparation before every attempt', async () => {
    const a = await solidPng(20, 20, [255, 255, 255]);
    const b = await editPng(a, fillRect(0, 0, 3, 3));
    const attempts: number[] = [];
    await captureStable(async (n) => { attempts.push(n); }, sequence([a, b, b, b, b, b]), DEFAULT_STABILITY, noSleep);
    expect(attempts).toEqual([1, 2]);
  });
});
