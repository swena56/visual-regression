
import type { Advice, Explanation, Severity, TraceEvent, UnstableElement } from '../../shared/explanation';

/** Types, constants and pure functions of the review page. */
export interface CaptureRow {
  id: string; run_id: string; status: string; review_status: string; review_comment: string; viewport: string;
  browser_key: string; reference_revision: number; current_sha256: string | null; reference_sha256: string | null;
  diff_sha256: string | null; width: number | null; height: number | null; reference_width: number | null;
  /** Rows only one image has, when content moved; the other image is drawn with a gap there. */
  alignment?: { y: number; height: number; kind: 'added' | 'removed' } | null;
  reference_height: number | null; mismatch_pixels: number | null; mismatch_pct: number | null;
  raw_mismatch_pixels: number | null; regions: { x: number; y: number; width: number; height: number }[];
  duration_ms: number | null; key: string; scenario_id: string; scenario_name: string; tags: string[];
  project_id: string; project_name: string; item_status: string; item_error: string | null; unstable_reason: string | null; created_at: string;
  /** What it was compared with, and the branch whose references the run uses ('' = default branch). */
  change_signature: string | null;
  /** What changed on the page, the most important first. Null when the page behind the reference is not known. */
  severity: Severity | null; component: string | null; change_element: string | null; change_detail: string | null;
  baseline: string | null; branch: string | null; baseline_branch: string;
  /** Areas left out of this comparison, set by a reviewer or in the script. */
  ignore_regions?: Box[] | null;
  /** Set when the checkpoint had been set aside: this capture does not decide its run. */
  aside: Aside | null;
  /** Replaced by a retry: kept to look at, no longer counted and not to be approved. */
  superseded: boolean; retry: number;
  mask_regions: MaskRect[]; head_revision: number | null; head_sha256: string | null;
}

export interface Aside { reason: string; until: string; by: string }

/** What a capture was compared with, in words. */
export const BASELINES: Record<string, string> = {
  default: 'default branch', branch: 'this branch', 'merge-base': 'default branch at the merge base',
  'default-now': 'default branch today (merge base unknown)', 'carried-over': 'approval carried over from a branch',
};
/** True when this capture's image is the checkpoint's current reference (for example, a promoted first run). */
export const isCurrentReference = (r: CaptureRow) => !!r.head_revision && !!r.current_sha256 && r.head_sha256 === r.current_sha256;
/** A painted mask (page coordinates) that was excluded from comparison. */
export interface MaskRect { selector: string; x: number; y: number; width: number; height: number }
export interface Box { x: number; y: number; width: number; height: number }
/** An area that later runs do not compare. */
export interface IgnoredArea extends Box { id: string; reason: string; created_by: string }
/** Everything that did not count in this comparison: painted masks and ignored areas. */
export const excludedAreas = (c: CaptureRow): MaskRect[] => [...c.mask_regions, ...(c.ignore_regions ?? []).map((r) => ({ ...r, selector: 'ignored area' }))];
export type MaskView = 'hide' | 'translucent' | 'outline';
/** Advanced fields from GET /api/captures/:id, fetched when a capture is opened. */
export interface CaptureDetail {
  id: string; explanation: Explanation | null;
  environment: string; base_url: string;
  browser_version: string | null; reference_browser_version: string | null;
  diagnostics: { browserVersion?: string; consoleErrors?: string[]; pageErrors?: string[]; failedRequests?: string[]; events?: TraceEvent[] };
  comparison: { maxMismatchPct?: number; colorThreshold?: number; limits?: { by: string; reason: string } } | null;
  environment_changes: string[]; run_item_id: string;
  /** How the page was drawn. Older captures lack it, or parts of it. */
  capture_environment: { colorScheme?: 'light' | 'dark'; locale?: string } | null;
  stability: { advice?: Advice[]; scriptRevision?: string; attempts?: number; reason?: string; deviceScaleFactor?: number; elements?: UnstableElement[] };
}

export type Mode = 'side' | 'three' | 'slider' | 'overlay' | 'blink' | 'highlight' | 'current' | 'reference';
export type Fit = 'screen' | 'width' | 'height' | 'actual' | 'custom';
export type SortKey = 'project' | 'severity' | 'component' | 'diff' | 'newest';

export const MODES: { id: Mode; label: string; short: string; panels: number }[] = [
  { id: 'side', label: 'Side by side', short: 'Side by side', panels: 2 },
  { id: 'three', label: 'Reference · current · diff', short: 'Ref · cur · diff', panels: 3 },
  { id: 'overlay', label: 'Opacity overlay', short: 'Overlay', panels: 1 },
  { id: 'slider', label: 'Before / after slider', short: 'Slider', panels: 1 },
  { id: 'blink', label: 'Blink', short: 'Blink', panels: 1 },
  { id: 'highlight', label: 'Highlighted differences', short: 'Highlights', panels: 1 },
  { id: 'current', label: 'Current only', short: 'Current', panels: 1 },
  { id: 'reference', label: 'Reference only', short: 'Reference', panels: 1 },
];

// Quick filters map to server-side filters so counts stay accurate across pages.
export const QUICK: { id: string; label: string; query: Record<string, string> }[] = [
  { id: 'all', label: 'All', query: {} },
  { id: 'changed', label: 'Changed', query: { status: 'visual_change' } },
  { id: 'high', label: 'High severity', query: { severity: 'high' } },
  { id: 'missing', label: 'New', query: { status: 'missing_reference' } },
  { id: 'unstable', label: 'Unstable', query: { status: 'unstable' } },
  { id: 'pending', label: 'Pending', query: { reviewStatus: 'pending', aside: 'false' } },
  { id: 'aside', label: 'Set aside', query: { aside: 'true' } },
  { id: 'superseded', label: 'Before a retry', query: { superseded: 'true' } },
  { id: 'approved', label: 'Approved', query: { reviewStatus: 'approved' } },
  { id: 'rejected', label: 'Rejected', query: { reviewStatus: 'rejected' } },
  { id: 'promoted', label: 'Promoted', query: { reviewStatus: 'promoted' } },
  { id: 'passed', label: 'Passed', query: { status: 'passed' } },
];

export const GROUP_H = 48;
export const ROW_H = 60;
export const PAGE = 500;

export const clampScale = (s: number) => Math.min(16, Math.max(0.05, s));
/** By component, the same header on many pages is one group; captures without a known component keep one per checkpoint. */
export const groupKeyOf = (r: CaptureRow, sort: SortKey) => (sort === 'component' && r.component ? `component|${r.project_id}|${r.component}` : `${r.scenario_id}|${r.key}`);
const VP_ORDER: Record<string, number> = { desktop: 0, tablet: 1, mobile: 2 };

/** Whether a person has to look at it, now or before: a match with its reference settles itself. */
export const asksForDecision = (r: CaptureRow) => r.status !== 'passed' && !r.aside && !r.superseded;

/** Why a capture cannot be promoted, or null when it can. Mirrors the server's preview rules for display only. */
export function ineligibleReason(r: CaptureRow): string | null {
  if (r.superseded) return 'replaced by a retry';
  if (r.review_status === 'promoted') return 'already promoted';
  if (r.status === 'passed') return 'no change to promote';
  if (r.status === 'unstable') return 'unstable, not promotable';
  if (r.status === 'script_failure' || r.status === 'infra_failure') return 'run failed';
  if (r.item_status !== 'done') return 'its scenario did not finish';
  return null;
}
export const isNewReference = (r: CaptureRow) => r.status === 'missing_reference' || r.reference_revision === 0;

export interface Group { key: string; scenario: string; checkpoint: string; project: string; items: CaptureRow[]; /** Set when the group is a component instead of a checkpoint. */ component?: string }

export function buildGroups(rows: CaptureRow[], sort: SortKey): Group[] {
  const map = new Map<string, Group>();
  for (const r of rows) {
    const key = groupKeyOf(r, sort);
    let g = map.get(key);
    if (!g) { g = { key, scenario: r.scenario_name, checkpoint: r.key, project: r.project_name, items: [], ...(sort === 'component' && r.component ? { component: r.component } : {}) }; map.set(key, g); }
    g.items.push(r);
  }
  const groups = [...map.values()];
  for (const g of groups) {
    g.items.sort((a, b) => (g.component ? a.scenario_name.localeCompare(b.scenario_name) || a.key.localeCompare(b.key) : 0) || (VP_ORDER[a.viewport] ?? 9) - (VP_ORDER[b.viewport] ?? 9) || a.browser_key.localeCompare(b.browser_key));
  }
  const maxPct = (g: Group) => Math.max(...g.items.map((i) => i.mismatch_pct ?? -1));
  const newest = (g: Group) => Math.max(...g.items.map((i) => Date.parse(i.created_at)));
  const rank = { high: 0, medium: 1, low: 2 };
  // Not rated comes after medium: it may be anything, but nothing says it is serious.
  const worst = (g: Group) => Math.min(...g.items.map((i) => (i.severity ? rank[i.severity] : i.status === 'passed' ? 3 : 1.5)));
  if (sort === 'severity') groups.sort((a, b) => worst(a) - worst(b) || maxPct(b) - maxPct(a) || a.scenario.localeCompare(b.scenario));
  else if (sort === 'component') groups.sort((a, b) => Number(!a.component) - Number(!b.component) || worst(a) - worst(b) || b.items.length - a.items.length || (a.component ?? a.scenario).localeCompare(b.component ?? b.scenario));
  else if (sort === 'diff') groups.sort((a, b) => maxPct(b) - maxPct(a) || a.scenario.localeCompare(b.scenario));
  else if (sort === 'newest') groups.sort((a, b) => newest(b) - newest(a));
  else groups.sort((a, b) => a.project.localeCompare(b.project) || a.scenario.localeCompare(b.scenario) || a.checkpoint.localeCompare(b.checkpoint));
  return groups;
}

export type Entry =
  | { kind: 'group'; key: string; group: Group; top: number; h: number }
  | { kind: 'row'; key: string; row: CaptureRow; top: number; h: number };

/** The status to show: the review outcome, or the comparison result while there is none. */
export const statusOf = (r: CaptureRow) => (r.review_status === 'pending' ? r.status : r.review_status);

export function activeIndexLabel(order: CaptureRow[], id: string): string {
  const i = order.findIndex((r) => r.id === id);
  return i < 0 ? '' : `${i + 1} / ${order.length}`;
}

/** Size of the canvas that holds both images, so an added or removed part is never cut off. */
export function canvasOf(c: CaptureRow): { w: number; h: number } {
  const w = c.width ?? c.reference_width ?? 1, h = c.height ?? c.reference_height ?? 1;
  return { w: Math.max(w, c.reference_width ?? w), h: Math.max(h, c.reference_height ?? h) };
}

/** "120 px taller", "8 px narrower, 40 px shorter", or null when both images have the same size. */
export function sizeChange(c: CaptureRow): string | null {
  if (!c.width || !c.height || !c.reference_width || !c.reference_height) return null;
  const dw = c.width - c.reference_width, dh = c.height - c.reference_height;
  const parts = [dw && `${Math.abs(dw)} px ${dw > 0 ? 'wider' : 'narrower'}`, dh && `${Math.abs(dh)} px ${dh > 0 ? 'taller' : 'shorter'}`].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

