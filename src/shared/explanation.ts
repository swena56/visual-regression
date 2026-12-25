/** Why a capture differs from its reference, in terms of the page's elements. Written by the server, shown in review. */

export interface Area { x: number; y: number; width: number; height: number }

/**
 * - `rendering`: pixels of the element changed, but nothing recorded about it did: image content, a canvas, a
 *   pseudo-element or a font.
 */
export type ChangeKind = 'added' | 'removed' | 'text' | 'style' | 'image' | 'resized' | 'moved' | 'rendering';

export interface ElementChange {
  kind: ChangeKind;
  /** The element as people would write it: `button.primary`. */
  element: string;
  /** The part of the page it belongs to: `header.site-header`. */
  component: string;
  /** What happened, in words, without the element. */
  detail: string;
  /** Where, on the canvas that holds both images. */
  box: Area;
  styles?: { property: string; from: string; to: string }[];
}

export type Severity = 'high' | 'medium' | 'low';
export const SEVERITIES: readonly Severity[] = ['high', 'medium', 'low'];

export interface Explanation {
  /** The rule that decided the severity. */
  reason: string;
  changes: ElementChange[];
  /** Changes left out of the list because there were too many. */
  more: number;
  /** Differences in the page that changed no pixel in the image. */
  invisible: number;
  /** For each changed region of the capture, the index of the change that best accounts for it. */
  regions: (number | null)[];
}

/** An element that keeps a page from settling, and the selector that would mask it. */
export interface UnstableElement { element: string; selector: string; cause: string; box: Area }

/** One thing that happened while a scenario ran, in milliseconds since its script started. */
export interface TraceEvent { at: number; kind: 'step' | 'navigate' | 'checkpoint' | 'console' | 'error' | 'request' | 'log'; text: string }

/** Why a page did not settle and what to do about it, the likeliest cause first (capture/advice.ts). */
export interface Advice { cause: 'clock' | 'data' | 'late-content' | 'animation' | 'layout' | 'fonts' | 'unknown'; what: string; fix: string; selector?: string }

/** One request the page made. `ms` is null when it never finished. */
export interface NetworkEntry { at: number; method: string; url: string; type: string; status: number | null; ms: number | null; error?: string }
export interface ConsoleEntry { at: number; type: string; text: string; source?: string }
