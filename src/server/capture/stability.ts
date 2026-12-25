import { compareImages, type Rect } from '../compare/compare.js';

export interface StabilityPolicy {
  /** Consecutive candidate frames per attempt. Must be >= 2. */
  frames: number;
  /** Quiet time between consecutive frames. */
  settleMs: number;
  /** Bounded number of attempts (each attempt re-runs readiness and takes fresh frames). */
  maxAttempts: number;
  /** Maximum allowed mismatch percentage between any two consecutive frames. Never raised automatically. */
  maxFramePairDiffPct: number;
  colorThreshold: number;
}

export const DEFAULT_STABILITY: StabilityPolicy = {
  frames: 3,
  settleMs: 150,
  maxAttempts: 3,
  maxFramePairDiffPct: 0,
  colorThreshold: 0.1,
};

export interface FramePairDiff {
  attempt: number;
  pair: [number, number];
  mismatchPct: number;
  mismatchPixels: number;
  dimensionsMatch: boolean;
  regions: Rect[];
}

export interface StabilityReport {
  stable: boolean;
  attempts: number;
  policy: StabilityPolicy;
  pairs: FramePairDiff[];
  /** Regions that changed in any failing pair, merged into a list for the diagnostics view. */
  changingRegions: Rect[];
  /** Human-readable explanation when unstable. */
  reason?: string;
  /** The last two frames that differed, and where. Only for a page that did not settle. */
  evidence?: { attempt: number; before: Buffer; after: Buffer; diff: Buffer };
  /** The last captured frame (accepted frame, or the final candidate when unstable). */
  frame: Buffer;
}

export type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Captures consecutive frames until two successive attempts yield identical frames.
 *
 * - `prepare` runs before every attempt (readiness, masks, animation freezing).
 * - `takeFrame` produces one PNG.
 * - Consecutive frames are compared pixel-for-pixel. If every pair is within the policy, the last
 *   frame is accepted. Otherwise the attempt is retried; after `maxAttempts` the capture is reported
 *   as unstable with the regions that kept changing. The policy is never relaxed to pass.
 */
export async function captureStable(
  prepare: (attempt: number) => Promise<void>,
  takeFrame: () => Promise<Buffer>,
  policy: StabilityPolicy = DEFAULT_STABILITY,
  sleep: Sleep = realSleep,
): Promise<StabilityReport> {
  if (policy.frames < 2) throw new Error('stability.frames must be at least 2');
  const pairs: FramePairDiff[] = [];
  let lastFrame: Buffer | null = null;
  let reason: string | undefined;
  let evidence: StabilityReport['evidence'];

  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    await prepare(attempt);
    const frames: Buffer[] = [];
    for (let i = 0; i < policy.frames; i++) {
      if (i > 0) await sleep(policy.settleMs);
      frames.push(await takeFrame());
    }
    lastFrame = frames[frames.length - 1];

    let attemptStable = true;
    for (let i = 1; i < frames.length; i++) {
      // Byte-identical PNGs hold identical pixels, so the usual case needs no decoding.
      if (frames[i].equals(frames[i - 1])) {
        pairs.push({ attempt, pair: [i - 1, i], mismatchPct: 0, mismatchPixels: 0, dimensionsMatch: true, regions: [] });
        continue;
      }
      const cmp = await compareImages(frames[i], frames[i - 1], { colorThreshold: policy.colorThreshold });
      pairs.push({
        attempt,
        pair: [i - 1, i],
        mismatchPct: cmp.mismatchPct,
        mismatchPixels: cmp.mismatchPixels,
        dimensionsMatch: cmp.dimensionsMatch,
        regions: cmp.regions,
      });
      if (!cmp.dimensionsMatch || cmp.mismatchPct > policy.maxFramePairDiffPct) evidence = { attempt, before: frames[i - 1], after: frames[i], diff: cmp.diffPng };
      if (!cmp.dimensionsMatch) {
        attemptStable = false;
        reason = `frame size changed between consecutive frames (layout shift or viewport resize)`;
      } else if (cmp.mismatchPct > policy.maxFramePairDiffPct) {
        attemptStable = false;
        reason = `${cmp.mismatchPct.toFixed(3)}% of pixels changed between consecutive frames (limit ${policy.maxFramePairDiffPct}%)`;
      }
    }
    if (attemptStable) {
      return { stable: true, attempts: attempt, policy, pairs, changingRegions: [], frame: lastFrame };
    }
    if (attempt < policy.maxAttempts) await sleep(policy.settleMs * 2);
  }

  const changing = pairs.filter((p) => !p.dimensionsMatch || p.mismatchPct > policy.maxFramePairDiffPct);
  return {
    stable: false,
    attempts: policy.maxAttempts,
    policy,
    pairs,
    changingRegions: changing.flatMap((p) => p.regions).slice(0, 50),
    reason: `Did not stabilize after ${policy.maxAttempts} attempt(s): ${reason ?? 'unknown'}`,
    evidence,
    frame: lastFrame!,
  };
}
