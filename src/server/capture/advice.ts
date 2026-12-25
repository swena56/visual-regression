import type { Advice, UnstableElement } from '../../shared/explanation.js';
import type { FramePairDiff } from './stability.js';

export interface UnstableEvidence {
  pairs: Pick<FramePairDiff, 'dimensionsMatch' | 'mismatchPct'>[];
  elements: UnstableElement[];
  shifts: { element: string; dx: number; dy: number }[];
  fontsFailed: string[];
  clockFixed: boolean;
  randomFixed: boolean;
}

const CLOCK = /\d{1,2}:\d{2}|\d+\s*(s|sec|seconds?|min|minutes?|h|hours?|days?) ago|just now|\b(AM|PM)\b/i;

/** What to do about a page that does not settle: the likeliest cause first, each with where it was seen. */
export function adviseUnstable(e: UnstableEvidence): Advice[] {
  const out: Advice[] = [];
  const add = (cause: Advice['cause'], what: string, fix: string, selector?: string) => { out.push({ cause, what, fix, ...(selector ? { selector } : {}) }); };
  for (const u of e.elements) {
    if (/^its text|^its .*text/.test(u.cause) && CLOCK.test(u.cause)) {
      add('clock', `${u.element} shows the time: ${u.cause}`, e.clockFixed
        ? 'The clock of the page is fixed, so this text comes from the server. Return fixed test data, or mask the element.'
        : 'Set "Fixed date and time" in the project settings. If the text comes from the server, return fixed test data or mask it.', u.selector);
    } else if (/^its text|^its .*text/.test(u.cause)) {
      add('data', `${u.element} changes its text: ${u.cause}`, `Serve fixed test data for it (mockResponse, or a test data reset in the project settings)${e.randomFixed ? '' : ', and set a random seed'}. Otherwise mask it.`, u.selector);
    } else if (/appeared/.test(u.cause)) {
      add('late-content', `${u.element} appeared while the page was being captured`, 'Wait for it: add its selector to the capture\'s waitFor, or to "Ready when" in the project settings.', u.selector);
    } else if (/loading/.test(u.cause)) {
      add('late-content', `${u.element}: ${u.cause}`, 'Wait for the image with waitFor, or serve a fixed one with mockResponse.', u.selector);
    } else {
      add('animation', `${u.element}: ${u.cause}`, 'CSS animations are already stopped, so a script, a canvas or media draws this. Turn it off under prefers-reduced-motion (which is set during runs), or mask it.', u.selector);
    }
  }
  for (const s of e.shifts.slice(0, 3)) {
    if (out.some((a) => a.selector && a.what.startsWith(s.element))) continue;
    add('layout', `${s.element} moved by ${Math.round(s.dx)}, ${Math.round(s.dy)} px while the page was being captured`, 'Something above it loads late. Give that content a fixed size, or wait for it with waitFor.');
  }
  if (e.fontsFailed.length) add('fonts', `these fonts did not load: ${e.fontsFailed.join(', ')}`, 'Text is drawn in a fallback font until they do. Check the font address and that the browser may reach it.');
  if (!out.length && e.pairs.some((p) => !p.dimensionsMatch)) add('layout', 'the page changed its height between frames', 'Content is still being added. Wait for the last of it with waitFor, or capture one element instead of the full page.');
  if (!out.length) add('unknown', 'no single element accounts for the difference', 'Compare the two frames on the diagnostics page. If the difference is at the edges of text or images only, it is a rendering difference.');
  return out.slice(0, 6);
}
