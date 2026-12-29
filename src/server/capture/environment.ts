import type { ColorScheme } from './engine.js';

/** Everything outside the page that decides how it is drawn. Kept with each capture and with the reference made from it. */
export interface CaptureEnvironment {
  /** Such as "Chrome/160.0.8195.19". */
  browser: string;
  platform: string;
  /** Changes when a font is added, removed or updated. */
  fonts: string | null;
  width: number;
  height: number;
  pixelRatio: number;
  /** Left out by versions before 1.1, which always used light. */
  colorScheme?: ColorScheme;
  timezone: string;
  locale: string;
  frozenTime: string | null;
  randomSeed: number | null;
}

const NAMES: Record<keyof CaptureEnvironment, string> = {
  browser: 'browser', platform: 'operating system', fonts: 'installed fonts', width: 'screen width', height: 'screen height', pixelRatio: 'pixel ratio', colorScheme: 'colour scheme',
  timezone: 'time zone', locale: 'locale', frozenTime: 'fixed clock', randomSeed: 'random seed',
};
const show = (v: unknown) => (v === null || v === undefined ? 'none' : String(v));

/**
 * How two environments differ, in words. What is not known about one of them, because it is older than this record, is
 * left out rather than reported as a difference.
 */
export function environmentChanges(reference: Partial<CaptureEnvironment> | null | undefined, current: Partial<CaptureEnvironment> | null | undefined): string[] {
  if (!reference || !current) return [];
  [reference, current] = [{ colorScheme: 'light', ...reference }, { colorScheme: 'light', ...current }];
  return (Object.keys(NAMES) as (keyof CaptureEnvironment)[])
    .filter((k) => k in reference && k in current && reference[k] !== current[k] && !(k === 'fonts' && (!reference.fonts || !current.fonts)))
    .map((k) => (k === 'fonts' ? 'the installed fonts differ' : `${NAMES[k]}: ${show(reference[k])} → ${show(current[k])}`));
}
