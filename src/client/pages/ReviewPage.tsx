import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as RMouseEvent, type PointerEvent as RPointerEvent, type ReactNode } from 'react';
import { promptDialog } from '../components/Dialogs';
import { plural } from '../lib/format';
import { api, ApiError, artifactUrl, thumbUrl } from '../lib/api';
import { Badge } from './RunsPage';
import { usePersisted } from '../lib/prefs';
import { ResizeHandle } from '../components/ResizeHandle';
import { useModal } from '../lib/modal';
import { Icon } from '../components/Icon';
import { UiPromptDialog } from '../components/UiPromptDialog';

interface CaptureRow {
  id: string; run_id: string; status: string; review_status: string; review_comment: string; viewport: string;
  browser_key: string; reference_revision: number; current_sha256: string | null; reference_sha256: string | null;
  diff_sha256: string | null; width: number | null; height: number | null; reference_width: number | null;
  /** Rows only one image has, when content moved; the other image is drawn with a gap there. */
  alignment?: { y: number; height: number; kind: 'added' | 'removed' } | null;
  reference_height: number | null; mismatch_pixels: number | null; mismatch_pct: number | null;
  raw_mismatch_pixels: number | null; regions: { x: number; y: number; width: number; height: number }[];
  duration_ms: number | null; key: string; scenario_id: string; scenario_name: string; tags: string[];
  project_id: string; project_name: string; item_error: string | null; unstable_reason: string | null; created_at: string;
  /** What it was compared with, and the branch whose references the run uses ('' = default branch). */
  change_signature: string | null;
  baseline: string | null; branch: string | null; baseline_branch: string;
  mask_regions: MaskRect[]; head_revision: number | null; head_sha256: string | null;
}

/** True when this capture's image is the checkpoint's current reference (for example, a promoted first run). */
const BASELINES: Record<string, string> = {
  default: 'default branch', branch: 'this branch', 'merge-base': 'default branch at the merge base',
  'default-now': 'default branch today (merge base unknown)', 'carried-over': 'approval carried over from a branch',
};
const isCurrentReference = (r: CaptureRow) => !!r.head_revision && !!r.current_sha256 && r.head_sha256 === r.current_sha256;
/** A painted mask (page coordinates) that was excluded from comparison. */
interface MaskRect { selector: string; x: number; y: number; width: number; height: number }
type MaskView = 'hide' | 'translucent' | 'outline';
interface PreviewRow {
  captureId: string; scenarioName: string; captureKey: string; viewport: string; status: string; eligible: boolean;
  reasons: string[]; expectedRevision: number; currentReferenceRevision: number; currentReferenceSha256: string | null; proposedSha256: string | null;
  mismatchPct: number | null; scriptRevision: string | null; branch: string; newRevision: number;
}

/** Advanced fields from GET /api/captures/:id, fetched when a capture is opened. */
interface CaptureDetail {
  environment: string; base_url: string;
  browser_version: string | null; reference_browser_version: string | null;
  diagnostics: { browserVersion?: string; consoleErrors?: string[]; pageErrors?: string[]; failedRequests?: unknown[] };
  stability: { scriptRevision?: string; attempts?: number; reason?: string; deviceScaleFactor?: number };
}

type Mode = 'side' | 'three' | 'slider' | 'overlay' | 'blink' | 'highlight' | 'current' | 'reference';
type Fit = 'screen' | 'width' | 'height' | 'actual' | 'custom';
type SortKey = 'project' | 'diff' | 'newest';

const MODES: { id: Mode; label: string; short: string; panels: number }[] = [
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
const QUICK: { id: string; label: string; query: Record<string, string> }[] = [
  { id: 'all', label: 'All', query: {} },
  { id: 'changed', label: 'Changed', query: { status: 'visual_change' } },
  { id: 'missing', label: 'Missing reference', query: { status: 'missing_reference' } },
  { id: 'unstable', label: 'Unstable', query: { status: 'unstable' } },
  { id: 'pending', label: 'Pending review', query: { reviewStatus: 'pending' } },
  { id: 'approved', label: 'Approved', query: { reviewStatus: 'approved' } },
  { id: 'rejected', label: 'Rejected', query: { reviewStatus: 'rejected' } },
  { id: 'promoted', label: 'Promoted', query: { reviewStatus: 'promoted' } },
  { id: 'passed', label: 'Passed', query: { status: 'passed' } },
];

const SHORTCUTS: [string, string][] = [
  ['j / ↓', 'Next capture'], ['k / ↑', 'Previous capture'], ['Shift + j / k', 'Extend selection while moving'],
  ['x', 'Select or deselect the active capture'], ['Shift + click', 'Select a range of captures'], ['/', 'Search captures'],
  ['a', 'Approve change'], ['r', 'Reject change (asks for a comment)'], ['d', 'Defer: move to next unreviewed'],
  ['p', 'Promote to reference (Enter confirms in the dialog)'], ['Shift + p', 'Approve and promote'],
  ['1 – 8', 'Comparison mode (1 side, 2 three-panel, 3 overlay, 4 slider, 5 blink, 6 highlights, 7 current, 8 reference)'],
  ['m', 'Cycle comparison mode'],
  ['0', 'Fit to screen'], ['w / h', 'Fit to width / height'], ['9 or z', 'Actual pixels (100%), or back to fit'], ['+ / −', 'Zoom in / out'],
  ['Mouse wheel', 'Zoom at the pointer'], ['Double-click', 'Zoom in 2× or return to fit'], ['Drag', 'Pan the image'],
  ['n / Shift + n', 'Next / previous changed region'], ['f', 'Toggle full screen'], ['e', 'Edit the scenario script that made this capture'], ['u', 'UI clean-up prompt (optionally analysed by Claude)'], ['Esc', 'Leave full screen or close a dialog'], ['?', 'Show this list'],
];

const GROUP_H = 32;
const ROW_H = 64;
const PAGE = 500;

const clampScale = (s: number) => Math.min(16, Math.max(0.05, s));
const groupKeyOf = (r: CaptureRow) => `${r.scenario_id}|${r.key}`;
const VP_ORDER: Record<string, number> = { desktop: 0, tablet: 1, mobile: 2 };

/** Why a capture cannot be promoted, or null when it can. Mirrors the server's preview rules for display only. */
function ineligibleReason(r: CaptureRow): string | null {
  if (r.review_status === 'promoted') return 'already promoted';
  if (r.status === 'passed') return 'no change to promote';
  if (r.status === 'unstable') return 'unstable, not promotable';
  if (r.status === 'script_failure' || r.status === 'infra_failure') return 'run failed';
  return null;
}
const isNewReference = (r: CaptureRow) => r.status === 'missing_reference' || r.reference_revision === 0;

const TONE: Record<string, { dot: string; text: string }> = {
  emerald: { dot: 'bg-emerald-500', text: 'text-emerald-700 dark:text-emerald-300' },
  teal: { dot: 'bg-teal-500', text: 'text-teal-700 dark:text-teal-300' },
  red: { dot: 'bg-red-500', text: 'text-red-700 dark:text-red-300' },
  amber: { dot: 'bg-amber-500', text: 'text-amber-700 dark:text-amber-300' },
  blue: { dot: 'bg-blue-500', text: 'text-blue-700 dark:text-blue-300' },
  orange: { dot: 'bg-orange-500', text: 'text-orange-700 dark:text-orange-300' },
  slate: { dot: 'bg-slate-400', text: 'text-slate-600 dark:text-slate-400' },
};

/** One label per capture: review outcome wins over the comparison result. */
function stateOf(r: CaptureRow): { label: string; tone: string } {
  if (r.review_status === 'promoted') return { label: 'promoted', tone: 'emerald' };
  if (r.review_status === 'approved') return { label: 'approved', tone: 'teal' };
  if (r.review_status === 'rejected') return { label: 'rejected', tone: 'red' };
  switch (r.status) {
    case 'visual_change': return { label: 'changed', tone: 'amber' };
    case 'missing_reference': return { label: 'missing reference', tone: 'blue' };
    case 'unstable': return { label: 'unstable', tone: 'orange' };
    case 'passed': return { label: 'passed', tone: 'slate' };
    case 'script_failure': return { label: 'script failure', tone: 'red' };
    case 'infra_failure': return { label: 'infra failure', tone: 'red' };
    default: return { label: r.status.replace(/_/g, ' '), tone: 'slate' };
  }
}

function StatusPill({ r }: { r: CaptureRow }) {
  const s = stateOf(r);
  return (
    <span className={`inline-flex items-center gap-1.5 text-[12px] font-medium ${TONE[s.tone].text}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${TONE[s.tone].dot}`} />{s.label}
    </span>
  );
}

interface Group { key: string; scenario: string; checkpoint: string; project: string; items: CaptureRow[] }

function buildGroups(rows: CaptureRow[], sort: SortKey): Group[] {
  const map = new Map<string, Group>();
  for (const r of rows) {
    const key = groupKeyOf(r);
    let g = map.get(key);
    if (!g) { g = { key, scenario: r.scenario_name, checkpoint: r.key, project: r.project_name, items: [] }; map.set(key, g); }
    g.items.push(r);
  }
  const groups = [...map.values()];
  for (const g of groups) {
    g.items.sort((a, b) => (VP_ORDER[a.viewport] ?? 9) - (VP_ORDER[b.viewport] ?? 9) || a.browser_key.localeCompare(b.browser_key));
  }
  const maxPct = (g: Group) => Math.max(...g.items.map((i) => i.mismatch_pct ?? -1));
  const newest = (g: Group) => Math.max(...g.items.map((i) => Date.parse(i.created_at)));
  if (sort === 'diff') groups.sort((a, b) => maxPct(b) - maxPct(a) || a.scenario.localeCompare(b.scenario));
  else if (sort === 'newest') groups.sort((a, b) => newest(b) - newest(a));
  else groups.sort((a, b) => a.project.localeCompare(b.project) || a.scenario.localeCompare(b.scenario) || a.checkpoint.localeCompare(b.checkpoint));
  return groups;
}

type Entry =
  | { kind: 'group'; key: string; group: Group; top: number; h: number }
  | { kind: 'row'; key: string; row: CaptureRow; top: number; h: number };

export function ReviewPage({ initialRunId, selectNew = false, navigate }: {
  initialRunId: string | null; navigate: (to: string) => void;
  /** Opened from a run's "Review new screenshots": show the captures without a reference, all selected, ready to promote. */
  selectNew?: boolean;
}) {
  // Opens the scenario studio (script editor) on the Projects page for the scenario that produced a capture.
  const openScript = (r: CaptureRow) => navigate(`/projects?id=${r.project_id}&scenario=${r.scenario_id}`);
  const [runId, setRunId] = useState<string | null>(initialRunId);
  const [quick, setQuick] = usePersisted<string>('vr.review.quick', 'all');
  const [viewport, setViewport] = useState('');
  const [minPct, setMinPct] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = usePersisted<SortKey>('vr.review.sort', 'project');
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<CaptureRow[]>([]);
  const [total, setTotal] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [promote, setPromote] = useState<{ ids: string[]; approveFirst: boolean } | null>(null);
  const [uiPromptFor, setUiPromptFor] = useState<CaptureRow | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [help, setHelp] = useState(false);
  const [singleKeys, setSingleKeys] = usePersisted<boolean>('vr.review.singleKeys', true);
  const [guided, setGuided] = usePersisted<boolean>('vr.review.guided', true);
  const [listWidth, setListWidth] = usePersisted<number>('vr.review.listWidth', 340);
  const [mode, setMode] = usePersisted<Mode>('vr.review.mode', 'side');
  const [zoom, setZoom] = useState<{ fit: Fit; custom: number }>({ fit: 'screen', custom: 1 });
  const [regionCmd, setRegionCmd] = useState<{ dir: number; nonce: number } | null>(null);
  const [opacity, setOpacity] = useState(50);
  const [split, setSplit] = useState(50);
  const [paneSplit, setPaneSplit] = usePersisted<number>('vr.review.paneSplit', 50);
  const [maskView, setMaskView] = usePersisted<MaskView>('vr.review.maskView', 'outline');
  const [box, setBox] = useState({ w: 0, h: 0 });
  const [listView, setListView] = useState({ scroll: 0, height: 600 });
  const [detail, setDetail] = useState<CaptureDetail | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const prefetched = useRef<HTMLImageElement[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<string | null>(null);
  const allOrderRef = useRef<CaptureRow[]>([]);

  useEffect(() => { setRunId(initialRunId); setOffset(0); }, [initialRunId]);

  const load = useCallback(() => {
    const q = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
    if (runId) q.set('runId', runId);
    for (const [k, v] of Object.entries(QUICK.find((x) => x.id === quick)?.query ?? {})) q.set(k, v);
    if (viewport) q.set('viewport', viewport);
    if (minPct) q.set('minMismatchPct', minPct);
    return api<{ total: number; items: CaptureRow[] }>(`/api/captures?${q}`).then((r) => {
      setRows(r.items);
      setTotal(r.total);
      setActiveId((cur) => (cur && r.items.some((x) => x.id === cur) ? cur : r.items[0]?.id ?? null));
    }).catch((e: Error) => setError(e.message));
  }, [runId, quick, viewport, minPct, offset]);

  useEffect(() => { void load(); }, [load]);

  const newPending = useRef(selectNew);
  useEffect(() => { if (newPending.current) setQuick('missing'); }, [setQuick]);
  useEffect(() => {
    // Wait for the filtered list: the first response may still hold every capture of the run.
    if (!newPending.current || quick !== 'missing' || !rows.length || rows.some((r) => r.status !== 'missing_reference' || r.run_id !== runId)) return;
    newPending.current = false;
    setSelected(new Set(rows.filter((r) => !ineligibleReason(r)).map((r) => r.id)));
  }, [rows, quick, runId]);

  // Load advanced details for the active capture. A response for a capture the user has already left is ignored.
  useEffect(() => {
    if (!activeId) { setDetail(null); return; }
    let current = true;
    setDetail(null);
    api<CaptureDetail>(`/api/captures/${activeId}`).then((d) => { if (current) setDetail(d); }).catch(() => { if (current) setDetail(null); });
    return () => { current = false; };
  }, [activeId]);

  // Prefetch the next captures' images; stop the previous prefetch so stale requests do not compete with the active capture.
  useEffect(() => {
    for (const img of prefetched.current) img.src = '';
    prefetched.current = [];
    if (!activeId) return;
    const i = allOrderRef.current.findIndex((r) => r.id === activeId);
    if (i < 0) return;
    for (const r of allOrderRef.current.slice(i + 1, i + 3)) {
      for (const sha of [r.current_sha256, r.reference_sha256]) {
        const url = artifactUrl(sha);
        if (!url) continue;
        const img = new Image();
        img.src = url;
        prefetched.current.push(img);
      }
    }
  }, [activeId]);

  // Track the list viewport height for windowing.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setListView((v) => ({ ...v, height: el.clientHeight })));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Track the image area size so fit modes can compute scale.
  const hasActive = !!activeId;
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setBox({ w: entry.contentRect.width, h: entry.contentRect.height }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasActive]);

  const visible = useMemo(() => {
    const s = search.trim().toLowerCase();
    return s ? rows.filter((r) => `${r.project_name} ${r.scenario_name} ${r.key} ${r.viewport} ${r.browser_key}`.toLowerCase().includes(s)) : rows;
  }, [rows, search]);
  const groups = useMemo(() => buildGroups(visible, sort), [visible, sort]);
  const allOrder = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const visOrder = useMemo(() => groups.flatMap((g) => (collapsed.has(g.key) ? [] : g.items)), [groups, collapsed]);
  const byId = useMemo(() => new Map(rows.map((r) => [r.id, r])), [rows]);
  // The browser key only tells captures apart when more than one browser is in the list.
  const multiBrowser = useMemo(() => new Set(rows.map((r) => r.browser_key)).size > 1, [rows]);
  // Captures without a comparison (first runs, unstable) may have no stored size; measure the image instead,
  // otherwise the viewer's fit maths has nothing to work with and the image is drawn far off screen.
  const [measured, setMeasured] = useState<Record<string, { w: number; h: number }>>({});
  const rawActive = activeId ? byId.get(activeId) ?? null : null;
  const needsSize = rawActive && rawActive.width === null && rawActive.reference_width === null ? rawActive.current_sha256 : null;
  useEffect(() => {
    if (!needsSize || measured[needsSize]) return;
    const img = new Image();
    img.onload = () => setMeasured((m) => ({ ...m, [needsSize]: { w: img.naturalWidth, h: img.naturalHeight } }));
    img.src = artifactUrl(needsSize)!;
  }, [needsSize, measured]);
  const active = useMemo(() => {
    const m = needsSize ? measured[needsSize] : undefined;
    return rawActive && m ? { ...rawActive, width: m.w, height: m.h } : rawActive;
  }, [rawActive, needsSize, measured]);

  allOrderRef.current = allOrder;

  const entries = useMemo(() => {
    const items: Entry[] = [];
    let y = 0;
    for (const g of groups) {
      items.push({ kind: 'group', key: `g:${g.key}`, group: g, top: y, h: GROUP_H });
      y += GROUP_H;
      if (collapsed.has(g.key)) continue;
      for (const r of g.items) { items.push({ kind: 'row', key: r.id, row: r, top: y, h: ROW_H }); y += ROW_H; }
    }
    return { items, height: y };
  }, [groups, collapsed]);
  // Only the rows inside (or just outside) the viewport are rendered.
  const windowed = useMemo(() => {
    const top = listView.scroll - 200;
    const bottom = listView.scroll + listView.height + 200;
    return entries.items.filter((e) => e.top + e.h >= top && e.top <= bottom);
  }, [entries, listView]);

  // Keep the active row visible when navigating with the keyboard.
  useEffect(() => {
    const el = listRef.current;
    if (!el || !activeId) return;
    const e = entries.items.find((x) => x.kind === 'row' && x.key === activeId);
    if (!e) return;
    if (e.top < el.scrollTop) el.scrollTop = e.top - 8;
    else if (e.top + e.h > el.scrollTop + el.clientHeight) el.scrollTop = e.top + e.h - el.clientHeight + 8;
  }, [activeId, entries]);

  // ----- selection -----
  const toggleOne = (id: string) => setSelected((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const rangeTo = (id: string) => {
    const a = visOrder.findIndex((r) => r.id === anchorRef.current);
    const b = visOrder.findIndex((r) => r.id === id);
    if (a < 0 || b < 0) { toggleOne(id); return; }
    const [lo, hi] = a < b ? [a, b] : [b, a];
    setSelected((cur) => {
      const next = new Set(cur);
      for (let i = lo; i <= hi; i++) next.add(visOrder[i].id);
      return next;
    });
  };
  const onCheckbox = (r: CaptureRow, e: RMouseEvent) => {
    e.stopPropagation();
    if (e.shiftKey) rangeTo(r.id); else toggleOne(r.id);
    anchorRef.current = r.id;
  };
  const onRowClick = (r: CaptureRow, e: RMouseEvent) => {
    if (e.shiftKey) { rangeTo(r.id); setActiveId(r.id); }
    else if (e.ctrlKey || e.metaKey) { toggleOne(r.id); anchorRef.current = r.id; }
    else { setActiveId(r.id); anchorRef.current = r.id; }
  };
  const toggleGroup = (g: Group) => {
    const eligible = g.items.filter((r) => !ineligibleReason(r));
    const allOn = eligible.length > 0 && eligible.every((r) => selected.has(r.id));
    setSelected((cur) => {
      const next = new Set(cur);
      for (const r of eligible) { if (allOn) next.delete(r.id); else next.add(r.id); }
      return next;
    });
  };
  const selectAllEligible = () => setSelected(new Set([...selected, ...visible.filter((r) => !ineligibleReason(r)).map((r) => r.id)]));

  // What an action applies to: the selection when there is one, otherwise the active capture.
  const targetIds = selected.size ? [...selected] : activeId ? [activeId] : [];
  const targetRows = targetIds.map((id) => byId.get(id)).filter((r): r is CaptureRow => !!r);
  const targetEligible = targetRows.filter((r) => !ineligibleReason(r));
  const targetBlocked = targetRows.filter((r) => ineligibleReason(r));
  const targetNew = targetEligible.filter(isNewReference).length;
  const hiddenSelected = targetIds.length - targetRows.length;

  // The same change on other pages, so that a new header is one decision. Within the captures loaded here.
  const sameChange = active?.change_signature
    ? rows.filter((r) => r.change_signature === active.change_signature && r.baseline_branch === active.baseline_branch && !ineligibleReason(r)) : [];

  // ----- navigation and review actions -----
  const nextUnreviewed = (fromId: string | null, skip: Set<string>): string | null => {
    const start = fromId ? allOrder.findIndex((r) => r.id === fromId) : -1;
    const ordered = [...allOrder.slice(start + 1), ...allOrder.slice(0, start + 1)];
    return ordered.find((r) => r.review_status === 'pending' && !skip.has(r.id))?.id ?? null;
  };
  const advance = (skip: Set<string>) => {
    if (!guided) return;
    const next = nextUnreviewed(activeId, skip);
    if (next) setActiveId(next);
  };
  const deferNext = () => {
    const next = nextUnreviewed(activeId, new Set(targetIds));
    if (next) setActiveId(next);
  };

  const moveActive = (d: number, extend: boolean) => {
    if (!allOrder.length) return;
    const i = allOrder.findIndex((r) => r.id === activeId);
    const from = i < 0 ? (d > 0 ? -1 : allOrder.length) : i;
    const target = allOrder[Math.min(allOrder.length - 1, Math.max(0, from + d))];
    setActiveId(target.id);
    if (collapsed.has(groupKeyOf(target))) setCollapsed((c) => { const n = new Set(c); n.delete(groupKeyOf(target)); return n; });
    if (extend) setSelected((cur) => new Set([...cur, target.id]));
    else anchorRef.current = target.id;
  };

  const decide = async (decision: 'approved' | 'rejected', comment = '') => {
    const ids = targetIds;
    if (!ids.length) return;
    try {
      await api('/api/captures/review', { body: { captureIds: ids, decision, comment } });
      setError(null);
      setNotice(`${decision === 'approved' ? 'Approved' : 'Rejected'} ${plural(ids.length, 'capture')}`);
      advance(new Set(ids));
      setSelected(new Set());
      void load();
    } catch (e) { setError((e as Error).message); }
  };
  const reject = async () => {
    if (!targetIds.length) return;
    const comment = await promptDialog({ title: `Reject ${plural(targetIds.length, 'capture')}?`, message: 'Rejected changes stay out of the references. The comment is stored with the review.', label: 'Why is this change unexpected?', placeholder: 'e.g. button lost its border', multiline: true, confirmLabel: 'Reject change', danger: true });
    if (comment !== null) void decide('rejected', comment);
  };

  const openPromote = (approveFirst: boolean) => {
    if (!targetEligible.length) {
      const why = targetBlocked[0] ? ineligibleReason(targetBlocked[0]) : 'nothing is selected';
      setError(`Nothing can be promoted: ${why}.`);
      return;
    }
    setPromote({ ids: targetEligible.map((r) => r.id), approveFirst });
  };

  const regionNav = (dir: number) => setRegionCmd((c) => ({ dir, nonce: (c?.nonce ?? 0) + 1 }));

  // ----- zoom -----
  const { w: dimW, h: dimH } = active ? canvasOf(active) : { w: 1, h: 1 };
  const hasRef = !!active?.reference_sha256;
  // No reference yet: show the current capture on its own (spec 4).
  const eff: Mode = hasRef ? mode : 'current';
  const panels = MODES.find((m) => m.id === eff)?.panels ?? 1;
  // Side by side: the two panes share one scale, so fit to the narrower one.
  const availW = eff === 'side' ? Math.max(120, (box.w * Math.min(paneSplit, 100 - paneSplit)) / 100 - 24) : Math.max(120, box.w / panels - 24);
  const availH = Math.max(120, box.h - 60);
  const fitOf = (f: Fit) => (f === 'width' ? availW / dimW : f === 'height' ? availH / dimH : f === 'actual' ? 1
    : f === 'custom' ? zoom.custom : Math.min(availW / dimW, availH / dimH));
  const fitScale = clampScale(fitOf('screen'));
  const scale = clampScale(fitOf(zoom.fit));
  const zoomTo = (fit: Fit, custom = scale) => setZoom({ fit, custom: clampScale(custom) });

  const cycleMode = () => setMode(MODES[(MODES.findIndex((m) => m.id === mode) + 1) % MODES.length].id);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (promote) { if (e.key === 'Escape') setPromote(null); return; }
      if (uiPromptFor) return; // the dialog handles its own keys
      if (help) { if (e.key === 'Escape' || e.key === '?') setHelp(false); return; }
      const t = e.target as HTMLElement;
      // A ticked checkbox keeps the focus; the shortcuts must go on working then.
      if (t.closest('input:not([type="checkbox"]), textarea, select, [contenteditable="true"]')) {
        if (e.key === 'Escape') t.blur();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key;
      if (!singleKeys && !['ArrowDown', 'ArrowUp', 'Escape'].includes(k)) return;
      // Keys that open a dialog with a focused text field must not also type themselves into it.
      if (['p', 'P', 'r', 'u', 'e', '?'].includes(k)) e.preventDefault();
      if (k === 'j' || k === 'ArrowDown') { e.preventDefault(); moveActive(1, e.shiftKey); }
      else if (k === 'k' || k === 'ArrowUp') { e.preventDefault(); moveActive(-1, e.shiftKey); }
      else if (k === 'x' && activeId) { toggleOne(activeId); anchorRef.current = activeId; }
      else if (k === 'a') void decide('approved');
      else if (k === 'r') void reject();
      else if (k === 'd') deferNext();
      else if (k === 'p') openPromote(false);
      else if (k === 'P') openPromote(true);
      else if (k === 'f') setFullscreen((f) => !f);
      else if (k === 'e' && active) openScript(active);
      else if (k === 'u' && active) setUiPromptFor(active);
      else if (k === 'Escape') setFullscreen(false);
      else if (k === 'm') cycleMode();
      else if (/^[1-8]$/.test(k)) setMode(MODES[Number(k) - 1].id);
      else if (k === '0') zoomTo('screen', 1);
      else if (k === '9') zoomTo('actual', 1);
      else if (k === 'z') zoomTo(zoom.fit === 'actual' ? 'screen' : 'actual', 1);
      else if (k === 'w') zoomTo('width', 1);
      else if (k === 'h') zoomTo('height', 1);
      else if (k === '+' || k === '=') zoomTo('custom', scale * 1.25);
      else if (k === '-') zoomTo('custom', scale / 1.25);
      else if (k === 'n') regionNav(1);
      else if (k === 'N') regionNav(-1);
      else if (k === '/') { e.preventDefault(); searchRef.current?.focus(); }
      else if (k === '?') setHelp(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const reviewedVisible = visible.filter((r) => r.review_status !== 'pending').length;
  const selectedOutside = selected.size - [...selected].filter((id) => byId.has(id)).length;

  return (
    <div className={`flex h-full min-h-0 ${fullscreen ? 'fixed inset-0 z-40 bg-white dark:bg-slate-950' : ''}`}>
      <section style={{ width: fullscreen ? 0 : listWidth }} className={`flex shrink-0 flex-col border-r border-slate-200 dark:border-slate-800 ${fullscreen ? 'hidden' : ''}`}>
        <div className="space-y-2 border-b border-slate-200 p-2 text-xs dark:border-slate-800">
          <div className="relative">
            <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted"><Icon name="search" size={14} /></span>
            <input ref={searchRef} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search scenario, checkpoint, viewport  ( / )"
              className="w-full rounded border border-slate-300 bg-transparent py-1 pl-7 pr-2 dark:border-slate-700" />
          </div>
          <div className="flex flex-wrap gap-1">
            {QUICK.map((q) => (
              <button key={q.id} aria-pressed={quick === q.id} onClick={() => { setQuick(q.id); setOffset(0); }}
                className={`rounded-full border px-2 py-0.5 ${quick === q.id ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300 text-slate-600 hover:border-slate-400 dark:border-slate-700 dark:text-slate-300'}`}>
                {q.label}
              </button>
            ))}
          </div>
          <div className="grid grid-cols-[1fr_5.5rem_1fr] gap-1 text-xs">
            <select value={viewport} onChange={(e) => { setViewport(e.target.value); setOffset(0); }} aria-label="Viewport filter"
              className="min-w-0 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700 dark:bg-slate-900">
              <option value="">All viewports</option>
              {[...new Set(['desktop', 'tablet', 'mobile', ...rows.map((r) => r.viewport), ...(viewport ? [viewport] : [])])].map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <input value={minPct} onChange={(e) => { setMinPct(e.target.value); setOffset(0); }} placeholder="Min diff %" type="number" min="0" step="0.01" aria-label="Minimum difference percent"
              className="min-w-0 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
            <select value={sort} onChange={(e) => setSort(e.target.value as SortKey)} aria-label="Sort captures"
              className="min-w-0 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700 dark:bg-slate-900">
              <option value="project">By scenario</option>
              <option value="diff">Largest diff</option>
              <option value="newest">Newest</option>
            </select>
          </div>
          <div className="flex items-center justify-between text-[12px] text-muted">
            <span><b className="text-slate-700 dark:text-slate-200">{visible.length}</b> of {total} captures · {groups.length} groups{selected.size ? ` · ${selected.size} selected` : ''}</span>
            {runId && <button onClick={() => { setRunId(null); navigate('/review'); }} className="text-link">all runs</button>}
          </div>
          {total > PAGE && (
            <div className="flex items-center justify-between text-[12px] text-muted">
              <span>Page {Math.floor(offset / PAGE) + 1} of {Math.ceil(total / PAGE)}</span>
              <span className="space-x-2">
                <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} className="disabled:opacity-30">Prev</button>
                <button disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)} className="disabled:opacity-30">Next</button>
              </span>
            </div>
          )}
        </div>

        <div ref={listRef} onScroll={(e) => setListView((v) => ({ ...v, scroll: e.currentTarget.scrollTop }))} className="relative min-h-0 flex-1 overflow-auto">
          {visible.length === 0 && <p className="p-4 text-xs text-muted">{rows.length ? 'No captures match this search.' : 'No captures match these filters.'}</p>}
          <div style={{ height: entries.height }} className="relative">
            {windowed.map((e) => {
              if (e.kind === 'group') {
                const g = e.group;
                const eligible = g.items.filter((r) => !ineligibleReason(r));
                const allOn = eligible.length > 0 && eligible.every((r) => selected.has(r.id));
                const picked = g.items.filter((r) => selected.has(r.id)).length;
                const isCollapsed = collapsed.has(g.key);
                return (
                  <div key={e.key} style={{ top: e.top, height: e.h }}
                    className="absolute inset-x-0 flex items-center gap-1 border-b border-slate-200 bg-slate-100 px-1 text-xs dark:border-slate-800 dark:bg-slate-900">
                    <button onClick={() => setCollapsed((c) => { const n = new Set(c); if (n.has(g.key)) n.delete(g.key); else n.add(g.key); return n; })}
                      aria-label={isCollapsed ? 'Expand group' : 'Collapse group'} aria-expanded={!isCollapsed} className="grid size-6 shrink-0 place-items-center text-muted">
                      <Icon name={isCollapsed ? 'chevronRight' : 'chevronDown'} size={14} />
                    </button>
                    <input type="checkbox" checked={allOn} disabled={!eligible.length} onChange={() => toggleGroup(g)} className="m-1.5 shrink-0" aria-label="Select all eligible captures in this group" />
                    <div className="min-w-0 flex-1 truncate">
                      <span className="font-semibold">{g.scenario}</span> <span className="mono text-muted">· {g.checkpoint}</span>
                      {sort === 'project' && <span className="text-muted"> · {g.project}</span>}
                    </div>
                    {picked > 0 && <span className="text-link">{picked} sel</span>}
                    <span className="text-muted">{g.items.length}</span>
                  </div>
                );
              }
              const r = e.row;
              const isActive = r.id === activeId;
              return (
                <div key={e.key} style={{ top: e.top, height: e.h }} onClick={(ev) => onRowClick(r, ev)}
                  className={`absolute inset-x-0 flex cursor-pointer items-center gap-2 border-b border-slate-100 py-1.5 pl-7 pr-2 dark:border-slate-900 ${isActive ? 'bg-blue-50 dark:bg-slate-800' : 'hover:bg-slate-50 dark:hover:bg-slate-900'}`}>
                  <input type="checkbox" checked={selected.has(r.id)} onClick={(ev) => onCheckbox(r, ev)} onChange={() => undefined} aria-label={`Select ${r.viewport} ${r.browser_key}`} />
                  <div className="checker h-12 w-20 shrink-0 overflow-hidden rounded border border-slate-200 dark:border-slate-700">
                    {r.current_sha256
                      ? <img src={thumbUrl(r.current_sha256, 192) ?? undefined} width={80} height={48} loading="lazy" decoding="async" alt="" className="h-full w-full object-contain" />
                      : <div className="flex h-full items-center justify-center text-[11px] text-muted">no image</div>}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[13px] font-medium">
                      <span className="mono">{r.viewport}</span>
                      {r.width !== null && r.height !== null && <span className="text-[12px] font-normal text-muted">{r.width}×{r.height}</span>}
                      {multiBrowser && <><span className="text-muted">·</span><span className="truncate font-normal text-slate-600 dark:text-slate-300" title={r.browser_key}>{r.browser_key}</span></>}
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 text-[12px] text-muted">
                      <StatusPill r={r} />
                      {r.mismatch_pct !== null && <span className="mono">{r.mismatch_pct.toFixed(2)}%</span>}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {selected.size > 0 ? (
          <div className="border-t border-slate-200 bg-blue-50 p-2 text-xs dark:border-slate-800 dark:bg-slate-900">
            <div className="mb-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-[12px] text-slate-600 dark:text-slate-300">
              <span><b>{selected.size}</b> selected</span>
              <span><b>{targetEligible.length}</b> eligible</span>
              <span><b>{targetNew}</b> new {targetNew === 1 ? 'reference' : 'references'}</span>
              <span><b>{targetEligible.length - targetNew}</b> existing updated</span>
              {targetBlocked.length > 0 && <span className="text-amber-700 dark:text-amber-300">{targetBlocked.length} excluded</span>}
              {(hiddenSelected > 0 || selectedOutside > 0) && <span className="text-amber-700 dark:text-amber-300">{Math.max(hiddenSelected, selectedOutside)} outside this page</span>}
            </div>
            {targetBlocked.length > 0 && (
              <ul className="mb-1.5 max-h-16 overflow-auto text-[12px] text-amber-700 dark:text-amber-300">
                {targetBlocked.slice(0, 20).map((r) => <li key={r.id}>{r.scenario_name} · {r.key} ({r.viewport}): {ineligibleReason(r)}</li>)}
              </ul>
            )}
            <div className="flex flex-wrap gap-1.5">
              <button onClick={() => decide('approved')} className="rounded border border-slate-400 bg-white px-2 py-1 dark:border-slate-600 dark:bg-slate-800">Approve change</button>
              <button onClick={reject} className="rounded border border-red-400 bg-white px-2 py-1 text-red-700 dark:bg-slate-800 dark:text-red-300">Reject change</button>
              <button onClick={deferNext} className="rounded border border-slate-400 bg-white px-2 py-1 dark:border-slate-600 dark:bg-slate-800">Defer review</button>
              <button onClick={() => openPromote(false)} disabled={!targetEligible.length} className="rounded bg-emerald-700 px-2 py-1 text-white disabled:opacity-40">Promote to reference</button>
              <button onClick={() => openPromote(true)} disabled={!targetEligible.length} className="rounded bg-emerald-700 px-2 py-1 text-white disabled:opacity-40">Approve &amp; promote</button>
              <button onClick={() => setSelected(new Set())} className="px-2 py-1 text-link">Clear</button>
            </div>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 border-t border-slate-200 px-2 py-1.5 text-xs dark:border-slate-800">
            <span className="text-muted">Shift-click to select a range</span>
            <button onClick={selectAllEligible} disabled={!visible.some((r) => !ineligibleReason(r))} className="text-link disabled:opacity-40">Select all eligible</button>
          </div>
        )}
      </section>

      {!fullscreen && (
        <ResizeHandle label="Resize capture list" value={listWidth} min={240} max={640} step={20} onChange={setListWidth}
          fromPointer={(e) => { const startX = e.clientX; return (x) => listWidth + x - startX; }} />
      )}

      <section className="flex min-w-0 flex-1 flex-col">
        {/* Read out by screen readers: the result of an action, and which capture is open now. */}
        <p role="status" className="sr-only">{notice} {active && `${active.scenario_name}, ${active.key}, ${active.viewport}, ${active.status.replace('_', ' ')}, ${activeIndexLabel(allOrder, active.id)}`}</p>
        {error && <div role="alert" className="m-2 flex items-start justify-between gap-2 rounded border border-red-300 bg-red-50 p-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200">
          <span>{error}</span><button onClick={() => setError(null)} aria-label="Dismiss" className="shrink-0"><Icon name="close" size={14} /></button></div>}
        {notice && !error && <div className="flex items-center justify-between px-3 pt-2 text-xs text-emerald-700 dark:text-emerald-300"><span>{notice}</span>
          <span className="text-muted">{reviewedVisible} of {visible.length} reviewed · {visible.length - reviewedVisible} remaining</span></div>}

        {active ? (
          <>
            <header className="space-y-2 border-b border-slate-200 px-3 py-2 dark:border-slate-800">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="min-w-0 truncate text-sm font-semibold">{active.scenario_name} <span className="text-muted">/</span> <span className="mono font-normal">{active.key}</span></h2>
                <StatusPill r={active} />
                <div className="ml-auto flex items-center gap-1">
                  <span className="mr-1 text-[12px] text-muted">{activeIndexLabel(allOrder, active.id)}</span>
                  <button onClick={() => moveActive(-1, false)} title="Previous (k)" className="rounded border border-slate-300 p-1 dark:border-slate-700"><Icon name="chevronLeft" size={14} /></button>
                  <button onClick={() => moveActive(1, false)} title="Next (j)" className="rounded border border-slate-300 p-1 dark:border-slate-700"><Icon name="chevronRight" size={14} /></button>
                  <button onClick={() => setUiPromptFor(active)} title="Generate a UI clean-up prompt from this screenshot (u)" className="ml-1 rounded border border-slate-300 px-2 py-0.5 text-xs dark:border-slate-700">UI prompt</button>
                  <button onClick={() => openScript(active)} title="Edit the scenario script that made this capture (e)" className="ml-1 rounded border border-slate-300 px-2 py-0.5 text-xs dark:border-slate-700">Edit script</button>
                  <button onClick={() => setFullscreen((f) => !f)} title="Full screen (f)" className="ml-1 rounded border border-slate-300 px-2 py-0.5 text-xs dark:border-slate-700">{fullscreen ? 'Exit full screen' : 'Full screen'}</button>
                </div>
              </div>

              <dl className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-x-4 gap-y-1 text-xs">
                <Meta label="Project" value={active.project_name} />
                <Meta label="Browser" value={active.browser_key} />
                <Meta label="Viewport" value={`${active.viewport} · ${active.width ?? '–'}×${active.height ?? '–'}`} />
                <Meta label="Reference" value={!active.reference_sha256 && isCurrentReference(active) ? `this capture (r${active.head_revision})` : active.reference_sha256 ? `r${active.reference_revision}${active.reference_width && (active.reference_width !== active.width || active.reference_height !== active.height) ? ` (${active.reference_width}×${active.reference_height})` : ''}` : 'none yet'} />
                {active.branch && <Meta label="Branch" value={active.branch} />}
                {active.baseline && (active.baseline_branch || active.baseline === 'carried-over') && <Meta label="Compared with" value={BASELINES[active.baseline] ?? active.baseline} />}
                <Meta label="Changed pixels" value={active.mismatch_pixels !== null ? `${active.mismatch_pixels.toLocaleString()}${active.mismatch_pct !== null ? ` (${active.mismatch_pct.toFixed(3)}%)` : ''}` : '–'} />
                {sizeChange(active) && <Meta label="Size change" value={sizeChange(active)!} />}
                <Meta label="Changed regions" value={String(active.regions.length)} />
                <Meta label="Capture duration" value={active.duration_ms !== null ? `${active.duration_ms} ms` : '–'} />
                <Meta label="Stability" value={active.status === 'unstable' ? `unstable: ${active.unstable_reason ?? 'unknown'}` : 'stable'} />
                <Meta label="Review" value={active.review_status} />
                <Meta label="Browser version" value={!detail ? '…' : detail.browser_version ?? detail.diagnostics.browserVersion ?? '–'} />
                <Meta label="Device pixel ratio" value={!detail ? '…' : detail.stability.deviceScaleFactor !== undefined ? String(detail.stability.deviceScaleFactor) : '–'} />
                <Meta label="Environment" value={detail ? `${detail.environment}` : '…'} />
                <Meta label="Script revision" value={!detail ? '…' : detail.stability.scriptRevision ? detail.stability.scriptRevision.slice(0, 12) : '–'} />
              </dl>

              {sameChange.length > 1 && sameChange.some((r) => r.id === active.id) && (
                <div className="flex flex-wrap items-center gap-3 rounded border border-blue-300 bg-blue-50 px-2 py-1 text-xs text-blue-900 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-100">
                  <span>Exactly the same change appears in {plural(sameChange.length - 1, 'other capture')} in this list.</span>
                  <button onClick={() => setSelected(new Set(sameChange.map((r) => r.id)))} className="rounded border border-blue-400 px-2 py-0.5 font-medium dark:border-blue-700">Select all {sameChange.length}</button>
                </div>
              )}
              {isCurrentReference(active) && active.reference_revision !== active.head_revision && (
                <p className="rounded border border-emerald-300 bg-emerald-50 px-2 py-1 text-xs text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-100">
                  This capture is the current reference (r{active.head_revision}).
                </p>
              )}
              {!isCurrentReference(active) && active.head_revision !== null && active.head_revision > active.reference_revision && (
                <p className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
                  Historical result: this comparison was made against r{active.reference_revision}. The current reference is r{active.head_revision}, so this result may no longer apply.
                </p>
              )}
              {detail?.browser_version && detail.reference_browser_version && detail.browser_version !== detail.reference_browser_version && (
                <p className="rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
                  The browser changed since the reference was made ({detail.reference_browser_version}, now {detail.browser_version}). Small differences in text or edges may come from that and not from the page.
                </p>
              )}
              {!active.reference_sha256 && !isCurrentReference(active) && (
                <div className="flex flex-wrap items-center gap-3 rounded-md border border-blue-300 bg-blue-50 px-3 py-2 text-xs dark:border-blue-800 dark:bg-blue-950">
                  <span className="min-w-0 flex-1 text-blue-900 dark:text-blue-100">
                    No reference has been established for this checkpoint yet, so the current capture is shown on its own.
                    Creating a reference makes it the baseline that future runs are compared against.
                  </span>
                  <button onClick={() => openPromote(false)} disabled={!targetEligible.length}
                    className="rounded bg-blue-600 px-3 py-1 text-white disabled:opacity-40">
                    Create reference{selected.size > 1 ? `s (${targetEligible.length})` : ''}
                  </button>
                </div>
              )}
              {active.status === 'unstable' && <p className="text-xs text-amber-700 dark:text-amber-300">Unstable: {active.unstable_reason}. Not promotable. Fix the page or script rather than raising thresholds.</p>}
              {(active.status === 'script_failure' || active.status === 'infra_failure') && <p className="text-xs text-red-600">{active.item_error}</p>}

              <details className="text-[12px] text-muted">
                <summary className="cursor-pointer select-none">Inspector</summary>
                <div className="mono mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 break-all">
                  <span>capture</span><span>{active.id}</span>
                  <span>run</span><span>{active.run_id}</span>
                  <span>current sha</span><span>{active.current_sha256 ?? '–'}</span>
                  <span>reference sha</span><span>{active.reference_sha256 ?? '–'}</span>
                  <span>diff sha</span><span>{active.diff_sha256 ?? '–'}</span>
                  <span>in ignored areas</span><span>{active.raw_mismatch_pixels === null || active.mismatch_pixels === null ? '–' : `${active.raw_mismatch_pixels - active.mismatch_pixels} px`}</span>
                  <span>review comment</span><span>{active.review_comment || '–'}</span>
                  <span>created</span><span>{new Date(active.created_at).toLocaleString()}</span>
                  <span>excluded regions</span><span>{active.mask_regions.length}</span>
                  <span>base url</span><span>{detail?.base_url ?? '…'}</span>
                  <span>attempts</span><span>{detail?.stability.attempts ?? '…'}</span>
                  <span>stability</span><span>{detail?.stability.reason ?? (active.unstable_reason ?? 'stable')}</span>
                  <span>console errors</span><span>{detail?.diagnostics.consoleErrors?.length ?? '…'}</span>
                  <span>page errors</span><span>{detail?.diagnostics.pageErrors?.length ?? '…'}</span>
                  <span>failed requests</span><span>{detail?.diagnostics.failedRequests?.length ?? '…'}</span>
                </div>
                {active.mask_regions.length > 0 && (
                  <div className="mt-2">
                    <div className="mb-0.5 font-medium text-slate-600 dark:text-slate-300">Excluded from comparison (masked before capture)</div>
                    <ul className="mono space-y-0.5">
                      {active.mask_regions.map((m, i) => (
                        <li key={i} className="break-all">{m.selector} · {m.width}×{m.height} at {m.x},{m.y}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {detail?.diagnostics.pageErrors?.length ? (
                  <ul className="mt-1 list-disc pl-5 text-red-600 dark:text-red-300">{detail.diagnostics.pageErrors.slice(0, 5).map((e, i) => <li key={i} className="break-all">{e}</li>)}</ul>
                ) : null}
              </details>
            </header>

            <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 px-3 py-1.5 text-xs dark:border-slate-800">
              <div className="flex flex-wrap overflow-hidden rounded border border-slate-300 dark:border-slate-700">
                {MODES.map((m, i) => {
                  const needsRef = m.id !== 'current' && !hasRef;
                  return (
                    <button key={m.id} onClick={() => setMode(m.id)} disabled={needsRef} title={`${m.label} (${i + 1})`}
                      className={`px-2 py-1 disabled:opacity-40 ${eff === m.id ? 'bg-blue-600 text-white' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
                      {m.short}
                    </button>
                  );
                })}
              </div>
              <div className="flex overflow-hidden rounded border border-slate-300 dark:border-slate-700">
                <button onClick={() => zoomTo('screen', 1)} title="Fit to screen (0)" className={`px-2 py-1 ${zoom.fit === 'screen' ? 'bg-slate-200 dark:bg-slate-700' : ''}`}>Fit</button>
                <button onClick={() => zoomTo('width', 1)} title="Fit width (w)" className={`px-2 py-1 ${zoom.fit === 'width' ? 'bg-slate-200 dark:bg-slate-700' : ''}`}>Width</button>
                <button onClick={() => zoomTo('height', 1)} title="Fit height (h)" className={`px-2 py-1 ${zoom.fit === 'height' ? 'bg-slate-200 dark:bg-slate-700' : ''}`}>Height</button>
                <button onClick={() => zoomTo('actual', 1)} title="Actual pixels (9)" className={`px-2 py-1 ${zoom.fit === 'actual' ? 'bg-slate-200 dark:bg-slate-700' : ''}`}>100%</button>
              </div>
              <div className="flex items-center overflow-hidden rounded border border-slate-300 dark:border-slate-700">
                <button onClick={() => zoomTo('custom', scale / 1.25)} aria-label="Zoom out (-)" className="px-2 py-1"><Icon name="minus" size={12} /></button>
                <span className="mono w-12 text-center">{Math.round(scale * 100)}%</span>
                <button onClick={() => zoomTo('custom', scale * 1.25)} aria-label="Zoom in (+)" className="px-2 py-1"><Icon name="plus" size={12} /></button>
              </div>
              {(eff === 'overlay' || eff === 'highlight') && (
                <label className="flex items-center gap-1.5">{eff === 'overlay' ? 'Opacity' : 'Diff opacity'}
                  <input type="range" min="0" max="100" value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} /></label>
              )}
              {eff === 'slider' && <label className="flex items-center gap-1.5">Split <input type="range" min="0" max="100" value={split} onChange={(e) => setSplit(Number(e.target.value))} /></label>}
              <label className="flex items-center gap-1.5">Masks
                <select value={maskView} onChange={(e) => setMaskView(e.target.value as MaskView)} aria-label="Mask display"
                  className="rounded border border-slate-300 bg-transparent px-1 py-0.5 dark:border-slate-700 dark:bg-slate-900">
                  <option value="outline">outline</option>
                  <option value="translucent">translucent</option>
                  <option value="hide">hidden</option>
                </select>
              </label>
              {active.regions.length > 0 && (
                <div className="flex items-center gap-1">
                  <button onClick={() => regionNav(-1)} title="Previous changed region (Shift+n)" className="rounded border border-slate-300 p-1 dark:border-slate-700"><Icon name="arrowUp" size={12} /></button>
                  <button onClick={() => regionNav(1)} title="Next changed region (n)" className="rounded border border-slate-300 p-1 dark:border-slate-700"><Icon name="arrowDown" size={12} /></button>
                  <span className="text-muted">{plural(active.regions.length, 'changed region')}</span>
                </div>
              )}
              <div className="ml-auto flex flex-wrap items-center gap-1.5">
                {selected.size > 0 && <span className="text-[12px] text-blue-700 dark:text-blue-300">applies to {targetIds.length} selected</span>}
                <button onClick={() => decide('approved')} title="Approve change (a)" className="rounded border border-slate-400 px-2 py-1 dark:border-slate-600">Approve change</button>
                <button onClick={reject} title="Reject change (r)" className="rounded border border-red-400 px-2 py-1 text-red-700 dark:text-red-300">Reject change</button>
                <button onClick={deferNext} title="Defer review (d)" className="rounded border border-slate-400 px-2 py-1 dark:border-slate-600">Defer</button>
                <button onClick={() => openPromote(false)} disabled={!targetEligible.length} title={targetBlocked.length && !targetEligible.length ? `Not promotable: ${ineligibleReason(targetBlocked[0])}` : 'Promote to reference (p)'}
                  className="rounded bg-emerald-700 px-2 py-1 text-white disabled:opacity-40">Promote to reference</button>
                <button onClick={() => openPromote(true)} disabled={!targetEligible.length} title="Approve and promote (Shift+p)"
                  className="rounded bg-emerald-800 px-2 py-1 text-white disabled:opacity-40">Approve &amp; promote</button>
              </div>
            </div>

            <div ref={boxRef} className="flex min-h-0 flex-1 p-2">
              <Stage key={active.id} c={active} mode={eff} scale={scale} fitScale={fitScale} onScaleChange={(s) => zoomTo('custom', s)}
                regionCmd={regionCmd} opacity={opacity} split={split} onSplit={setSplit} paneSplit={paneSplit} onPaneSplit={setPaneSplit} maskView={maskView} />
            </div>
          </>
        ) : (
          <div ref={boxRef} className="flex min-h-0 flex-1 items-center justify-center p-6 text-sm text-muted">
            {rows.length ? 'Select a capture to compare it.' : 'No captures match these filters. Runs produce captures; they appear here once executed.'}
          </div>
        )}

        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 px-3 py-1 text-[12px] text-muted dark:border-slate-800">
          <label className="flex items-center gap-1.5">
            <input type="checkbox" checked={guided} onChange={(e) => setGuided(e.target.checked)} />
            Guided: advance to the next unreviewed capture after a decision
          </label>
          <span className="space-x-2">
            <span>{reviewedVisible}/{visible.length} reviewed</span>
            <button onClick={() => setHelp(true)} className="inline-flex items-center gap-1 text-link"><Icon name="keyboard" size={12} />Shortcuts (?)</button>
          </span>
        </footer>
      </section>

      {uiPromptFor && (
        <UiPromptDialog captureId={uiPromptFor.id} title={`${uiPromptFor.scenario_name} / ${uiPromptFor.key} (${uiPromptFor.viewport})`}
          screenshotSha={uiPromptFor.current_sha256} onClose={() => setUiPromptFor(null)} />
      )}
      {promote && (
        <PromoteDialog captureIds={promote.ids} approveFirst={promote.approveFirst} onClose={() => setPromote(null)}
          onDone={(n, ids) => {
            setPromote(null);
            setSelected(new Set());
            setNotice(`Promoted ${plural(n, 'reference')}`);
            advance(new Set(ids));
            void load();
          }} />
      )}
      {help && <ShortcutHelp enabled={singleKeys} onEnable={setSingleKeys} onClose={() => setHelp(false)} />}
    </div>
  );
}

function activeIndexLabel(order: CaptureRow[], id: string): string {
  const i = order.findIndex((r) => r.id === id);
  return i < 0 ? '' : `${i + 1} / ${order.length}`;
}

/** Size of the canvas that holds both images, so an added or removed part is never cut off. */
function canvasOf(c: CaptureRow): { w: number; h: number } {
  const w = c.width ?? c.reference_width ?? 1, h = c.height ?? c.reference_height ?? 1;
  return { w: Math.max(w, c.reference_width ?? w), h: Math.max(h, c.reference_height ?? h) };
}

/** "120 px taller", "8 px narrower, 40 px shorter", or null when both images have the same size. */
function sizeChange(c: CaptureRow): string | null {
  if (!c.width || !c.height || !c.reference_width || !c.reference_height) return null;
  const dw = c.width - c.reference_width, dh = c.height - c.reference_height;
  const parts = [dw && `${Math.abs(dw)} px ${dw > 0 ? 'wider' : 'narrower'}`, dh && `${Math.abs(dh)} px ${dh > 0 ? 'taller' : 'shorter'}`].filter(Boolean);
  return parts.length ? parts.join(', ') : null;
}

/** One screenshot on the shared canvas. With a gap, its lower part moves down so it lines up with the other image. */
function Shot({ src, alt, w, h, scale, gap, opacity }: {
  src: string; alt: string; w: number; h: number; scale: number; gap?: { y: number; height: number } | null; opacity?: number;
}) {
  const img = (label: string, top = 0) => (
    <img src={src} alt={label} draggable={false} className="absolute left-0 block max-w-none select-none" style={{ top, width: w * scale, height: h * scale }} />
  );
  if (!gap) return <div className="absolute inset-0" style={{ opacity }}>{img(alt)}</div>;
  return (
    <div className="absolute inset-0" style={{ opacity }}>
      <div className="absolute left-0 top-0 overflow-hidden" style={{ width: w * scale, height: gap.y * scale }}>{img(alt)}</div>
      <div className="absolute left-0 overflow-hidden" style={{ top: (gap.y + gap.height) * scale, width: w * scale, height: (h - gap.y) * scale }}>
        {img('', -gap.y * scale)}
      </div>
    </div>
  );
}

function Meta({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] uppercase tracking-wide text-muted">{label}</dt>
      <dd className="truncate">{value}</dd>
    </div>
  );
}

interface StageProps {
  c: CaptureRow; mode: Mode; scale: number; fitScale: number; onScaleChange: (s: number) => void;
  regionCmd: { dir: number; nonce: number } | null; opacity: number; split: number; onSplit: (v: number) => void;
  paneSplit: number; onPaneSplit: (v: number) => void; maskView: MaskView;
}

/** Image workspace: panes share one scale and one scroll position, with wheel zoom, drag pan, double-click zoom and a minimap. */
function Stage({ c, mode, scale, fitScale, onScaleChange, regionCmd, opacity, split, onSplit, paneSplit, onPaneSplit, maskView }: StageProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollers = useRef<(HTMLDivElement | null)[]>([]);
  const center = useRef({ x: 0.5, y: 0.5 });
  const anchor = useRef<{ ix: number; iy: number; cx: number; cy: number } | null>(null);
  const regionIdx = useRef(-1);
  const [regionShown, setRegionShown] = useState(-1);
  const [blinkOn, setBlinkOn] = useState(false);
  const [minimap, setMinimap] = useState({ l: 0, t: 0, w: 1, h: 1 });

  const refUrl = artifactUrl(c.reference_sha256);
  const curUrl = artifactUrl(c.current_sha256);
  const diffUrl = artifactUrl(c.diff_sha256);
  const curW = c.width ?? c.reference_width ?? 1;
  const curH = c.height ?? c.reference_height ?? 1;
  const refW = c.reference_width ?? curW;
  const refH = c.reference_height ?? curH;
  const { w: allW, h: allH } = canvasOf(c);
  const curGap = c.alignment?.kind === 'removed' ? c.alignment : null;
  const refGap = c.alignment?.kind === 'added' ? c.alignment : null;
  const sized = (w: number, h: number) => ({ width: Math.round(w * scale), height: Math.round(h * scale) });

  // Reset the view when the capture changes (before the restore effect below runs).
  useLayoutEffect(() => {
    center.current = { x: 0.5, y: 0.5 };
    regionIdx.current = -1;
    setRegionShown(-1);
  }, [c.id]);

  useEffect(() => {
    if (mode !== 'blink') return;
    const t = setInterval(() => setBlinkOn((b) => !b), 600);
    return () => clearInterval(t);
  }, [mode]);

  // Restore the view after a scale change, a mode change (panes remount) or a capture change.
  // A pointer-anchored zoom keeps the point under the cursor in place.
  useLayoutEffect(() => {
    const els = scrollers.current.filter((el): el is HTMLDivElement => !!el);
    const a = anchor.current;
    anchor.current = null;
    for (const el of els) {
      if (a) {
        el.scrollLeft = a.ix * scale - a.cx;
        el.scrollTop = a.iy * scale - a.cy;
      } else {
        el.scrollLeft = center.current.x * el.scrollWidth - el.clientWidth / 2;
        el.scrollTop = center.current.y * el.scrollHeight - el.clientHeight / 2;
      }
    }
    if (els[0]) updateView(els[0]);
  }, [scale, mode, c.id]);

  // Mouse wheel zooms at the pointer. Attached natively so preventDefault works.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      const el = (e.target as HTMLElement).closest<HTMLDivElement>('[data-scroller]');
      if (!el) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
      const next = clampScale(scale * Math.exp(-e.deltaY * 0.0015));
      if (Math.abs(next - scale) < 1e-6) return;
      anchor.current = { ix: (el.scrollLeft + cx) / scale, iy: (el.scrollTop + cy) / scale, cx, cy };
      onScaleChange(next);
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => root.removeEventListener('wheel', onWheel);
  }, [scale, onScaleChange]);

  // Changed-region navigation: n / Shift+n (and the toolbar buttons) scroll the region into view.
  useEffect(() => {
    if (!regionCmd || !c.regions.length) return;
    const n = c.regions.length;
    const base = regionIdx.current < 0 ? (regionCmd.dir > 0 ? -1 : n) : regionIdx.current;
    const next = (base + regionCmd.dir + n) % n;
    regionIdx.current = next;
    setRegionShown(next);
    const r = c.regions[next];
    const el = scrollers.current.find((s): s is HTMLDivElement => !!s);
    el?.scrollTo({ left: Math.max(0, r.x * scale - 80), top: Math.max(0, r.y * scale - 80), behavior: 'smooth' });
    // Only when asked to move: zooming must not scroll back to the region.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [regionCmd]);

  function updateView(el: HTMLDivElement) {
    const sw = el.scrollWidth || 1, sh = el.scrollHeight || 1;
    setMinimap({ l: el.scrollLeft / sw, t: el.scrollTop / sh, w: el.clientWidth / sw, h: el.clientHeight / sh });
  }

  // Keep every pane at the same relative position, and remember the centre for the next mode or scale change.
  const onScrollEl = (el: HTMLDivElement) => {
    const sw = el.scrollWidth || 1, sh = el.scrollHeight || 1;
    center.current = { x: (el.scrollLeft + el.clientWidth / 2) / sw, y: (el.scrollTop + el.clientHeight / 2) / sh };
    const fx = el.scrollLeft / Math.max(1, sw - el.clientWidth);
    const fy = el.scrollTop / Math.max(1, sh - el.clientHeight);
    for (const s of scrollers.current) {
      if (!s || s === el) continue;
      const tx = fx * Math.max(0, s.scrollWidth - s.clientWidth);
      const ty = fy * Math.max(0, s.scrollHeight - s.clientHeight);
      if (Math.abs(s.scrollLeft - tx) > 0.5) s.scrollLeft = tx;
      if (Math.abs(s.scrollTop - ty) > 0.5) s.scrollTop = ty;
    }
    updateView(el);
  };

  const onPanStart = (e: RPointerEvent<HTMLDivElement>) => {
    if (mode === 'slider' || e.button !== 0) return;
    const el = e.currentTarget;
    const start = { x: e.clientX, y: e.clientY, l: el.scrollLeft, t: el.scrollTop };
    const move = (ev: PointerEvent) => {
      el.scrollLeft = start.l - (ev.clientX - start.x);
      el.scrollTop = start.t - (ev.clientY - start.y);
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const onDoubleClick = (e: RMouseEvent<HTMLDivElement>) => {
    if (mode === 'slider') return;
    const el = e.currentTarget;
    const rect = el.getBoundingClientRect();
    const cx = e.clientX - rect.left, cy = e.clientY - rect.top;
    const next = scale < 2 ? 2 : fitScale;
    anchor.current = { ix: (el.scrollLeft + cx) / scale, iy: (el.scrollTop + cy) / scale, cx, cy };
    onScaleChange(clampScale(next));
  };

  const regionBoxes = () => c.regions.map((r, i) => (
    <div key={i} className={`pointer-events-none absolute border-2 ${i === regionShown ? 'border-amber-400 bg-amber-400/20' : 'border-red-500/80'}`}
      style={{ left: r.x * scale, top: r.y * scale, width: r.width * scale, height: r.height * scale }} />
  ));

  // Excluded regions are drawn on every pane, including the difference image, so nothing is hidden silently.
  const maskLayer = () => (maskView === 'hide' ? null : c.mask_regions.map((m, i) => (
    <div key={`mask-${i}`} title={`Excluded from comparison by "${m.selector}"`}
      className={`pointer-events-none absolute ${maskView === 'outline' ? 'border border-dashed border-violet-500' : 'bg-violet-500/25'}`}
      style={{ left: m.x * scale, top: (m.y + (curGap && m.y >= curGap.y ? curGap.height : 0)) * scale, width: m.width * scale, height: m.height * scale }} />
  )));

  const pane = (idx: number, label: string, src: string | null, w: number, h: number, gap: typeof curGap = null, extra?: ReactNode) => (
    <div key={label} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="pb-1 text-[12px] font-medium uppercase tracking-wide text-muted">{label}</div>
      <div data-scroller ref={(el) => { scrollers.current[idx] = el; }} onScroll={(e) => onScrollEl(e.currentTarget)}
        onPointerDown={onPanStart} onDoubleClick={onDoubleClick}
        className="checker relative min-h-0 flex-1 cursor-grab overflow-auto rounded-md border border-slate-200 bg-slate-100 dark:border-slate-800 dark:bg-slate-950">
        {src ? (
          <div className="relative" style={sized(allW, allH)}>
            <Shot src={src} alt={label} w={w} h={h} scale={scale} gap={gap} />
            {extra}
            {maskLayer()}
          </div>
        ) : <div className="p-6 text-sm text-muted">No image</div>}
      </div>
    </div>
  );

  let body: ReactNode;
  if (mode === 'side') {
    body = (
      <>
        <div className="flex min-w-0" style={{ flex: `0 0 calc(${paneSplit}% - 4px)` }}>{pane(0, 'Reference', refUrl, refW, refH, refGap)}</div>
        <ResizeHandle label="Resize comparison panels" value={paneSplit} min={20} max={80} step={5} onChange={onPaneSplit} className="rounded"
          fromPointer={() => { const box = rootRef.current!.getBoundingClientRect(); return (x) => ((x - box.left) / box.width) * 100; }} />
        <div className="flex min-w-0 flex-1">{pane(1, 'Current', curUrl, curW, curH, curGap)}</div>
      </>
    );
  } else if (mode === 'three') {
    body = <>{pane(0, 'Reference', refUrl, refW, refH, refGap)}{pane(1, 'Current', curUrl, curW, curH, curGap)}{pane(2, 'Difference', diffUrl, allW, allH)}</>;
  } else if (mode === 'reference') {
    body = pane(0, 'Reference', refUrl, refW, refH, refGap);
  } else if (mode === 'blink') {
    body = blinkOn ? pane(0, 'Blinking: current', curUrl, curW, curH, curGap) : pane(0, 'Blinking: reference', refUrl, refW, refH, refGap);
  } else if (mode === 'highlight') {
    body = pane(0, 'Current with differences highlighted', curUrl, curW, curH, curGap, (
      <>
        {diffUrl && <img src={diffUrl} alt="" draggable={false} className="pointer-events-none absolute left-0 top-0 block max-w-none" style={{ ...sized(allW, allH), opacity: opacity / 100 }} />}
        {regionBoxes()}
      </>
    ));
  } else if (mode === 'overlay') {
    body = (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="pb-1 text-[12px] font-medium uppercase tracking-wide text-muted">Reference under current, at {opacity}% opacity</div>
        <div data-scroller ref={(el) => { scrollers.current[0] = el; }} onScroll={(e) => onScrollEl(e.currentTarget)} onPointerDown={onPanStart} onDoubleClick={onDoubleClick}
          className="checker relative min-h-0 flex-1 cursor-grab overflow-auto rounded-md border border-slate-200 bg-slate-100 dark:border-slate-800 dark:bg-slate-950">
          <div className="relative" style={sized(allW, allH)}>
            {refUrl && <Shot src={refUrl} alt="reference" w={refW} h={refH} scale={scale} gap={refGap} />}
            {curUrl && <Shot src={curUrl} alt="current" w={curW} h={curH} scale={scale} gap={curGap} opacity={opacity / 100} />}
          </div>
        </div>
      </div>
    );
  } else if (mode === 'slider') {
    body = (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="pb-1 text-[12px] font-medium uppercase tracking-wide text-muted">Drag the divider · reference left, current right · {Math.round(split)}%</div>
        <div data-scroller ref={(el) => { scrollers.current[0] = el; }} onScroll={(e) => onScrollEl(e.currentTarget)}
          className="checker relative min-h-0 flex-1 overflow-auto rounded-md border border-slate-200 bg-slate-100 dark:border-slate-800 dark:bg-slate-950">
          <div className="relative select-none" style={sized(allW, allH)}
            onPointerDown={(e) => {
              const box = e.currentTarget.getBoundingClientRect();
              const move = (ev: PointerEvent) => onSplit(Math.min(100, Math.max(0, ((ev.clientX - box.left) / box.width) * 100)));
              const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
              window.addEventListener('pointermove', move);
              window.addEventListener('pointerup', up);
              onSplit(Math.min(100, Math.max(0, ((e.clientX - box.left) / box.width) * 100)));
            }}>
            {/* Both layers are clipped at the divider, so neither shows through where the other is smaller. */}
            <div className="absolute inset-0" style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }}>
              {refUrl && <Shot src={refUrl} alt="reference" w={refW} h={refH} scale={scale} gap={refGap} />}
            </div>
            <div className="absolute inset-0" style={{ clipPath: `inset(0 0 0 ${split}%)` }}>
              {curUrl && <Shot src={curUrl} alt="current" w={curW} h={curH} scale={scale} gap={curGap} />}
            </div>
            <div className="pointer-events-none absolute inset-y-0 w-0.5 bg-blue-500" style={{ left: `${split}%` }} />
          </div>
        </div>
      </div>
    );
  } else {
    body = pane(0, 'Current', curUrl, curW, curH, curGap);
  }

  const showMinimap = minimap.w < 0.999 || minimap.h < 0.999;
  return (
    <div ref={rootRef} className="relative flex min-h-0 min-w-0 flex-1 gap-2">
      {body}
      {showMinimap && (
        <div className="absolute bottom-3 right-3 z-10 cursor-pointer overflow-hidden rounded border border-slate-400 bg-white/90 shadow dark:bg-slate-900/90" style={{ width: 160, height: (160 * allH) / allW }}
          title="Minimap: click to move the view"
          onPointerDown={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const fx = (e.clientX - rect.left) / rect.width, fy = (e.clientY - rect.top) / rect.height;
            for (const s of scrollers.current) {
              if (!s) continue;
              s.scrollLeft = fx * s.scrollWidth - s.clientWidth / 2;
              s.scrollTop = fy * s.scrollHeight - s.clientHeight / 2;
            }
          }}>
          {(curUrl ?? refUrl) && <Shot src={(curUrl ?? refUrl)!} alt="" w={curW} h={curH} scale={160 / allW} gap={curUrl ? curGap : null} />}
          <div className="pointer-events-none absolute border-2 border-blue-500 bg-blue-500/15"
            style={{ left: `${minimap.l * 100}%`, top: `${minimap.t * 100}%`, width: `${minimap.w * 100}%`, height: `${minimap.h * 100}%` }} />
        </div>
      )}
    </div>
  );
}

function ShortcutHelp({ enabled, onEnable, onClose }: { enabled: boolean; onEnable: (on: boolean) => void; onClose: () => void }) {
  const ref = useModal<HTMLDivElement>();
  const [q, setQ] = useState('');
  const shown = SHORTCUTS.filter(([keys, desc]) => `${keys} ${desc}`.toLowerCase().includes(q.trim().toLowerCase()));
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6" onMouseDown={onClose}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onMouseDown={(e) => e.stopPropagation()}
        className="flex max-h-[80vh] w-full max-w-md flex-col rounded-lg border border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900">
        <div className="space-y-2 border-b border-slate-200 p-3 dark:border-slate-800">
          <div className="flex items-center justify-between"><h2 className="font-semibold">Keyboard shortcuts</h2>
            <button onClick={onClose} aria-label="Close" className="text-muted"><Icon name="close" size={16} /></button></div>
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search shortcuts"
            className="w-full rounded border border-slate-300 bg-transparent px-2 py-1 text-sm dark:border-slate-700" />
          <label className="flex items-start gap-2 text-xs">
            <input type="checkbox" className="mt-0.5" checked={enabled} onChange={(e) => onEnable(e.target.checked)} />
            <span>Use these single-key shortcuts <span className="block text-muted">Turn off if you use speech input or press keys by accident. The up and down arrows and Esc always work.</span></span>
          </label>
        </div>
        <ul className="overflow-auto p-2 text-sm">
          {shown.map(([keys, desc]) => (
            <li key={desc} className="flex items-center justify-between gap-4 rounded px-2 py-1 hover:bg-slate-50 dark:hover:bg-slate-800">
              <span>{desc}</span><kbd className="mono shrink-0 rounded border border-slate-300 px-1.5 py-0.5 text-xs dark:border-slate-700">{keys}</kbd>
            </li>
          ))}
          {shown.length === 0 && <li className="px-2 py-2 text-muted">No shortcut matches.</li>}
        </ul>
      </div>
    </div>
  );
}

function PromoteDialog({ captureIds, approveFirst, onClose, onDone }: {
  captureIds: string[]; approveFirst: boolean; onClose: () => void; onDone: (n: number, ids: string[]) => void;
}) {
  const ref = useModal<HTMLDivElement>();
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<{ captureId: string; reason: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The parent passes a new array on every render; the ids themselves decide whether to ask again.
  const idList = captureIds.join(',');
  const loadPreview = useCallback(() => {
    api<{ items: PreviewRow[] }>('/api/promotions/preview', { body: { captureIds: idList.split(',').filter(Boolean) } })
      .then((r) => setPreview(r.items)).catch((e: Error) => setError(e.message));
  }, [idList]);
  useEffect(() => { loadPreview(); }, [loadPreview]);

  const eligible = (preview ?? []).filter((p) => p.eligible);
  const excluded = (preview ?? []).filter((p) => !p.eligible);
  const newCount = eligible.filter((p) => p.currentReferenceRevision === 0).length;
  const branches = [...new Set(eligible.map((p) => p.branch))];

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      if (approveFirst && eligible.length) {
        await api('/api/captures/review', { body: { captureIds: eligible.map((p) => p.captureId), decision: 'approved', comment: '' } });
      }
      await api('/api/promotions', {
        body: { items: eligible.map((p) => ({ captureId: p.captureId, expectedRevision: p.expectedRevision })), comment },
      });
      onDone(eligible.length, eligible.map((p) => p.captureId));
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setConflict(e.details ?? []);
        setError('Nothing was promoted. Some references changed or captures were not eligible. Review the list and try again.');
        loadPreview();
      } else {
        setError((e as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };

  // Enter confirms (the comment field has focus when the dialog opens); Escape is handled by the page.
  // A focused button keeps its own Enter behaviour, so Enter on Cancel still cancels.
  const canConfirm = !busy && preview !== null && eligible.length > 0;
  // Updated together with the screen, so an Enter pressed the moment the list appears is not lost.
  const onEnter = useRef<() => void>(() => undefined);
  useLayoutEffect(() => { onEnter.current = () => { if (canConfirm) void confirm(); }; });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      if (e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      onEnter.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  return (
    <div ref={ref} tabIndex={-1} className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-6 outline-none" role="dialog" aria-modal="true" aria-label="Promote to reference">
      <div className="flex max-h-[85vh] w-full max-w-4xl flex-col rounded-lg bg-white shadow-2xl dark:bg-slate-900">
        <header className="border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <h2 className="font-semibold">{approveFirst ? 'Approve and promote to reference' : 'Promote to reference'}</h2>
          <p className="text-xs text-muted">Only the listed captures change. Each one replaces its reference as a new revision; previous revisions stay in history. Unselected references are never touched.</p>
          {branches.some(Boolean) && (
            <p className="mt-2 rounded border border-blue-300 bg-blue-50 px-2 py-1 text-xs text-blue-900 dark:border-blue-800 dark:bg-blue-950 dark:text-blue-100">
              This changes the references of {branches.map((b) => (b ? `branch “${b}”` : 'the default branch')).join(' and ')} only.
            </p>
          )}
          {preview && (
            <p className="mt-2 text-xs">
              <b>{eligible.length}</b> to promote · <b>{newCount}</b> new · <b>{eligible.length - newCount}</b> existing updated · <b>{excluded.length}</b> excluded
            </p>
          )}
        </header>
        <div className="flex-1 overflow-auto p-4 text-xs">
          {!preview && !error && <p>Checking eligibility…</p>}
          {preview && (
            <table className="w-full text-left">
              <thead className="text-[12px] uppercase text-muted">
                <tr><th className="py-1">Scenario · checkpoint</th><th>Viewport</th><th>Status</th><th>Current reference</th><th>Will become</th><th>Result</th></tr>
              </thead>
              <tbody>
                {preview.map((p) => (
                  <tr key={p.captureId} className="border-t border-slate-200 dark:border-slate-800">
                    <td className="py-1.5">{p.scenarioName} · {p.captureKey}</td>
                    <td>{p.viewport}</td>
                    <td><Badge status={p.status} /></td>
                    <td className="mono">{p.currentReferenceRevision === 0 ? 'none' : `r${p.currentReferenceRevision}`}{p.currentReferenceSha256 ? ` ${p.currentReferenceSha256.slice(0, 8)}` : ''}</td>
                    <td className="mono">r{p.newRevision}{p.proposedSha256 ? ` ${p.proposedSha256.slice(0, 8)}` : ''}</td>
                    <td>{p.eligible ? <span className="text-emerald-700 dark:text-emerald-300">ready</span> : <span className="text-red-600">{p.reasons.join('; ')}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {excluded.length > 0 && <p className="mt-3 text-amber-700 dark:text-amber-300">{excluded.length === 1 ? '1 capture is' : `${excluded.length} captures are`} excluded and will not be promoted.</p>}
          {conflict && conflict.length > 0 && (
            <ul className="mt-3 list-disc pl-5 text-red-600">{conflict.map((c) => <li key={c.captureId}>{c.reason}</li>)}</ul>
          )}
          {error && <p className="mt-3 text-red-600">{error}</p>}
        </div>
        <footer className="flex items-center gap-3 border-t border-slate-200 p-3 dark:border-slate-800">
          <input autoFocus value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Approval comment (stored in reference history)"
            className="flex-1 rounded border border-slate-300 bg-transparent px-2 py-1.5 text-sm dark:border-slate-700" />
          <button onClick={onClose} className="rounded border border-slate-300 px-3 py-1.5 dark:border-slate-700">Cancel</button>
          <span className="hidden text-[12px] text-muted sm:inline"><kbd>Enter</kbd> to confirm · <kbd>Esc</kbd> to cancel</span>
          <button onClick={confirm} disabled={!canConfirm} title="Promote (Enter)"
            className="rounded bg-emerald-700 px-3 py-1.5 text-white disabled:opacity-40">
            {approveFirst ? 'Approve and promote' : 'Promote'} {eligible.length} reference{eligible.length === 1 ? '' : 's'}
          </button>
        </footer>
      </div>
    </div>
  );
}
