import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as RMouseEvent } from 'react';
import { confirmDialog, promptDialog } from '../components/Dialogs';
import { ResizeHandle } from '../components/ResizeHandle';
import { UiPromptDialog } from '../components/UiPromptDialog';
import { api, ApiError, artifactUrl } from '../lib/api';
import { plural } from '../lib/format';
import { modalOpen } from '../lib/modal';
import { useIsPhone, useIsWide, usePersisted, useTitle, type Navigate } from '../lib/prefs';
import { CheckpointDialog } from '../review/CheckpointDialog';
import { CaptureGrid, gridOrder } from '../review/CaptureGrid';
import { CaptureList, type Filters } from '../review/CaptureList';
import { DecisionBar } from '../review/DecisionBar';
import { DetailsPanel } from '../review/DetailsPanel';
import {
  asksForDecision,
  activeIndexLabel, buildGroups, canvasOf, clampScale, GROUP_H, groupKeyOf, ineligibleReason, isCurrentReference, isNewReference, MODES, PAGE, QUICK, ROW_H, sizeChange, statusOf,
  type Box, type CaptureDetail, type CaptureRow, type IgnoredArea, type Entry, type Fit, type Group, type MaskView, type Mode, type SortKey,
} from '../review/model';
import { IgnoreAreas } from '../review/IgnoreAreas';
import { PromoteDialog } from '../review/PromoteDialog';
import { ChangeSummary } from '../review/WhatChanged';
import { ShortcutHelp } from '../review/ShortcutHelp';
import { Stage } from '../review/Stage';
import { PHONE_MODES, Toolbar } from '../review/Toolbar';
import { cx, Button, EmptyState, IconButton, Menu, Notice, Sheet, StatusBadge, statusLabel } from '../ui';

export function ReviewPage({ initialRunId, captureId, selectNew = false, beforeRetry = false, navigate, onDecided }: {
  initialRunId: string | null; navigate: Navigate;
  /** Something was decided or promoted, so the number that waits has changed. */
  onDecided: () => void;
  /** The open capture. On a phone, no capture means the list. */
  captureId: string | null;
  /** Opened from a run's "Review new screenshots": show the captures without a reference, all selected, ready to promote. */
  selectNew?: boolean;
  /** Open with the captures that a retry replaced. */
  beforeRetry?: boolean;
}) {
  // Opens the scenario studio (script editor) on the Projects page for the scenario that produced a capture.
  const phone = useIsPhone();
  const wide = useIsWide();
  const openScript = (r: CaptureRow) => navigate(`/projects?id=${r.project_id}&scenario=${r.scenario_id}`);
  const [runId, setRunId] = useState<string | null>(initialRunId);
  const [quick, setQuick] = usePersisted<string>('vr.review.quick', 'all');
  const [viewport, setViewport] = useState('');
  const [minPct, setMinPct] = useState('');
  const [search, setSearch] = useState('');
  const [sort, setSort] = usePersisted<SortKey>('vr.review.sort', 'severity');
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<CaptureRow[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [total, setTotal] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(captureId);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [grid, setGrid] = useState(selectNew);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** What the last decision replaced, until something is promoted or the page is left. */
  const [undo, setUndo] = useState<{ text: string; decision: 'approved' | 'rejected'; before: { id: string; status: string; comment: string }[] } | null>(null);
  const [promote, setPromote] = useState<{ ids: string[]; approveFirst: boolean } | null>(null);
  const [settingsFor, setSettingsFor] = useState<CaptureRow | null>(null);
  const [uiPromptFor, setUiPromptFor] = useState<CaptureRow | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [help, setHelp] = useState(false);
  const [singleKeys, setSingleKeys] = usePersisted<boolean>('vr.review.singleKeys', true);
  const [guided, setGuided] = usePersisted<boolean>('vr.review.guided', true);
  const [listWidth, setListWidth] = usePersisted<number>('vr.review.listWidth', 340);
  const [mode, setMode] = usePersisted<Mode>('vr.review.mode', 'side');
  const [zoom, setZoom] = useState<{ fit: Fit; custom: number }>(() => ({ fit: phone ? 'width' : 'screen', custom: 1 }));
  const [regionCmd, setRegionCmd] = useState<{ dir: number; box?: Box; nonce: number } | null>(null);
  const [region, setRegion] = useState<number | null>(null);
  useEffect(() => { setRegion(null); setRegionCmd(null); }, [activeId]);
  const [opacity, setOpacity] = useState(50);
  const [split, setSplit] = useState(50);
  const [paneSplit, setPaneSplit] = usePersisted<number>('vr.review.paneSplit', 50);
  const [maskView, setMaskView] = usePersisted<MaskView>('vr.review.maskView', 'outline');
  const [detailsPinned, setDetailsPinned] = usePersisted<boolean>('vr.review.details', false);
  // Without room for a third column the details cover the page, so they never open by themselves there.
  const [detailsSheet, setDetailsSheet] = useState(false);
  const toggleDetails = () => (wide ? setDetailsPinned(!detailsPinned) : setDetailsSheet((o) => !o));
  const [box, setBox] = useState({ w: 0, h: 0 });
  /** The capture on which areas to ignore are being drawn. Opening another one ends it. */
  const [drawingOn, setDrawingOn] = useState<string | null>(null);
  const [draft, setDraft] = useState<Box | null>(null);
  const [ignored, setIgnored] = useState<IgnoredArea[]>([]);
  const drawing = drawingOn !== null && drawingOn === activeId;
  const draw = (id: string | null) => { setDrawingOn(id); setDraft(null); setIgnored([]); };
  // Also when coming back to the same capture later.
  useEffect(() => { setDrawingOn((on) => (on === activeId ? on : null)); }, [activeId]);
  const [listView, setListView] = useState({ scroll: 0, height: 600 });
  const [detail, setDetail] = useState<CaptureDetail | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const prefetched = useRef<HTMLImageElement[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const anchorRef = useRef<string | null>(null);
  const allOrderRef = useRef<CaptureRow[]>([]);

  useEffect(() => { setRunId(initialRunId); setOffset(0); }, [initialRunId]);

  // A link to a capture must work whatever filter was used last.
  const linked = useRef(captureId);
  const sortRef = useRef(sort);
  useEffect(() => { sortRef.current = sort; }, [sort]);
  const load = useCallback(() => {
    const q = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
    if (runId) q.set('runId', runId);
    for (const [k, v] of Object.entries(QUICK.find((x) => x.id === quick)?.query ?? {})) q.set(k, v);
    if (viewport) q.set('viewport', viewport);
    if (minPct) q.set('minMismatchPct', minPct);
    return api<{ total: number; items: CaptureRow[] }>(`/api/captures?${q}`).then((r) => {
      setRows(r.items);
      setTotal(r.total);
      setLoaded(true);
      const want = linked.current;
      linked.current = null;
      if (want && quick !== 'all' && !r.items.some((x) => x.id === want)) { linked.current = want; setQuick('all'); return; }
      // Starts at the top of the list as it is sorted, so that going on to the next one covers all.
      const first = buildGroups(r.items, sortRef.current)[0]?.items[0]?.id ?? null;
      setActiveId((cur) => (cur && r.items.some((x) => x.id === cur) ? cur : first));
    }).catch((e: Error) => setError(e.message));
  }, [runId, quick, setQuick, viewport, minPct, offset]);

  useEffect(() => { void load(); }, [load]);

  // ----- the open capture, kept in the address -----
  useEffect(() => { if (captureId) setActiveId(captureId); }, [captureId]);
  const urlTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(urlTimer.current), []);
  /** Opens a capture. `push` adds a history entry, so that Back returns to the list on a phone. */
  const open = (id: string, push = false) => {
    setActiveId(id);
    clearTimeout(urlTimer.current);
    const to = `/review?${new URLSearchParams({ ...(runId ? { runId } : {}), capture: id })}`;
    if (push) navigate(to);
    // Browsers limit how often the address may change, and a held arrow key moves fast.
    else urlTimer.current = setTimeout(() => {
      // On a phone, someone may have gone back to the list since, for example while an approval was being saved. Leave them there.
      if (phone && !/[?&]capture=/.test(window.location.hash)) return;
      navigate(to, { replace: true });
    }, 250);
  };

  const newPending = useRef(selectNew);
  useEffect(() => { if (newPending.current) setQuick('missing'); }, [setQuick]);
  useEffect(() => { if (beforeRetry) setQuick('superseded'); }, [beforeRetry, setQuick]);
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

  // Opening a picture of the grid puts it into the address, so Back returns to the grid.
  const showGrid = grid && captureId === null;
  const showCapture = !showGrid && (!phone || captureId !== null);
  const showList = !showGrid && !fullscreen && (!phone || !showCapture);

  // Track the list viewport height for windowing.
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setListView((v) => ({ ...v, height: el.clientHeight })));
    ro.observe(el);
    return () => ro.disconnect();
  }, [showList]);

  // Track the image area size so fit modes can compute scale.
  const hasActive = showCapture && rows.some((r) => r.id === activeId);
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
    if (e.shiftKey) { rangeTo(r.id); open(r.id); }
    else if (e.ctrlKey || e.metaKey) { toggleOne(r.id); anchorRef.current = r.id; }
    else { open(r.id, phone); anchorRef.current = r.id; }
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
  const targetIds = selected.size ? [...selected] : activeId && !showGrid ? [activeId] : [];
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
    return ordered.find((r) => r.review_status === 'pending' && asksForDecision(r) && !skip.has(r.id))?.id ?? null;
  };
  const advance = (skip: Set<string>) => {
    if (!guided || !showCapture) return;
    const next = nextUnreviewed(activeId, skip);
    if (next) open(next);
  };
  const deferNext = () => {
    const next = nextUnreviewed(activeId, new Set(targetIds));
    if (next) open(next);
  };

  const moveActive = (d: number, extend: boolean) => {
    if (!allOrder.length) return;
    const i = allOrder.findIndex((r) => r.id === activeId);
    const from = i < 0 ? (d > 0 ? -1 : allOrder.length) : i;
    const target = allOrder[Math.min(allOrder.length - 1, Math.max(0, from + d))];
    open(target.id);
    const group = groupKeyOf(target, sort);
    if (collapsed.has(group)) setCollapsed((c) => { const n = new Set(c); n.delete(group); return n; });
    if (extend) setSelected((cur) => new Set([...cur, target.id]));
    else anchorRef.current = target.id;
  };

  const decide = async (decision: 'approved' | 'rejected', comment = '') => {
    const ids = targetIds;
    if (!ids.length) return;
    try {
      await api('/api/captures/review', { body: { captureIds: ids, decision, comment, expected: Object.fromEntries(rows.filter((r) => ids.includes(r.id)).map((r) => [r.id, r.review_status])) } });
      setError(null);
      const text = `${decision === 'approved' ? 'Approved' : 'Rejected'} ${plural(ids.length, 'capture')}`;
      setNotice(text);
      // A promoted capture keeps its status, and of one outside this list the earlier decision is not known.
      const before = targetRows.filter((r) => r.review_status !== 'promoted' && r.review_status !== decision).map((r) => ({ id: r.id, status: r.review_status, comment: r.review_comment }));
      setUndo(before.length === ids.length ? { text, decision, before } : null);
      onDecided();
      advance(new Set(ids));
      setSelected(new Set());
      void load();
    } catch (e) {
      const changed = e instanceof ApiError && e.status === 409 ? (e.details as { reason: string }[]) : null;
      setError(changed ? `Nothing was stored, because somebody else decided meanwhile: ${changed.map((c) => c.reason).join('; ')}. The list now shows their decision; decide again to replace it.` : (e as Error).message);
      if (changed) void load();
    }
  };
  /** Puts back what the last decision replaced, unless somebody else decided since. */
  const undoDecision = async () => {
    if (!undo) return;
    const last = undo;
    setUndo(null);
    try {
      const kinds = new Map<string, typeof last.before>();
      for (const b of last.before) { const k = JSON.stringify([b.status, b.comment]); kinds.set(k, [...(kinds.get(k) ?? []), b]); }
      for (const same of kinds.values()) {
        await api('/api/captures/review', { body: { captureIds: same.map((b) => b.id), decision: same[0].status, comment: same[0].comment, expected: Object.fromEntries(same.map((b) => [b.id, last.decision])) } });
      }
      setError(null);
      onDecided();
      setNotice(`Undone: ${last.text.toLowerCase()}`);
      if (showCapture) open(last.before[0].id);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409 ? 'This can no longer be undone, because somebody else decided meanwhile. The list now shows their decision.' : (e as Error).message);
    }
    void load();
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

  /** Masks an element that keeps the page from settling: in the scenario's steps, or by saying what to write. */
  const maskElement = async (r: CaptureRow, selector: string) => {
    if (!(await confirmDialog({ title: `Mask ${selector}?`, confirmLabel: 'Mask it', message: `The capture step "${r.key}" gets this mask, as a new revision of the script. Whatever is masked is no longer checked, on every screen size.\n\nIf the checkpoint has a reference, the next run shows the mask as a change. Promote that once.` }))) return;
    try {
      const m = await api<{ added: true; revision: number } | { added: false; where: string; line: string }>(`/api/captures/${r.id}/mask`, { body: { selector } });
      setError(null);
      setNotice(m.added ? `Masked in "${r.key}" (script revision ${m.revision}). Run the scenario again to see the effect.` : null);
      if (!m.added && (await confirmDialog({ title: 'Add this mask by hand', confirmLabel: 'Open the scenario', message: `It is not added for you, because it belongs in ${m.where}.\n\nAdd:\n${m.line}` }))) openScript(r);
    } catch (e) { setError((e as Error).message); }
  };

  /** Points at an area of the images. On a small screen the details lie over them, so they close. */
  const showArea = (b: Box) => { setDetailsSheet(false); setRegionCmd((c) => ({ dir: 0, box: b, nonce: (c?.nonce ?? 0) + 1 })); };
  const openDetails = () => (wide ? setDetailsPinned(true) : setDetailsSheet(true));
  const regionNav = (dir: number) => setRegionCmd((c) => ({ dir, nonce: (c?.nonce ?? 0) + 1 }));

  // ----- zoom -----
  const { w: dimW, h: dimH } = active ? canvasOf(active) : { w: 1, h: 1 };
  const hasRef = !!active?.reference_sha256;
  // No reference yet: show the current capture on its own (spec 4).
  const eff: Mode = drawing || !hasRef ? 'current' : phone && !PHONE_MODES.includes(mode) ? 'highlight' : mode;
  const panels = MODES.find((m) => m.id === eff)?.panels ?? 1;
  // Side by side: the two panes share one scale, so fit to the narrower one.
  const availW = eff === 'side' ? Math.max(120, (box.w * Math.min(paneSplit, 100 - paneSplit)) / 100 - 24) : Math.max(120, box.w / panels - 20);
  const availH = Math.max(120, box.h - 44);
  const fitOf = (f: Fit) => (f === 'width' ? availW / dimW : f === 'height' ? availH / dimH : f === 'actual' ? 1
    : f === 'custom' ? zoom.custom : Math.min(availW / dimW, availH / dimH));
  const fitScale = clampScale(fitOf('screen'));
  const scale = clampScale(fitOf(zoom.fit));
  const zoomTo = (fit: Fit, custom = scale) => setZoom({ fit, custom: clampScale(custom) });

  const cycleMode = () => setMode(MODES[(MODES.findIndex((m) => m.id === mode) + 1) % MODES.length].id);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (modalOpen()) return;
      const t = e.target as HTMLElement;
      // A ticked checkbox keeps the focus; the shortcuts must go on working then.
      if (t.closest('input:not([type="checkbox"]), textarea, select, [contenteditable="true"]')) {
        if (e.key === 'Escape') t.blur();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && undo && !drawing) { e.preventDefault(); void undoDecision(); return; }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key;
      // Nothing is decided by accident while an area is being drawn.
      if (drawing) { if (k === 'Escape') draw(null); return; }
      if (!singleKeys && !['ArrowDown', 'ArrowUp', 'Escape'].includes(k)) return;
      // In the grid no capture is open, so only what applies to the ticked ones works.
      if (showGrid && !['a', 'r', 'p', 'P', '?'].includes(k)) return;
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
      else if (k === 'i' && active) toggleDetails();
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

  useTitle(1, active && `${active.key}, ${active.viewport}`);

  const toDecide = visible.filter(asksForDecision);
  const undecided = toDecide.filter((r) => r.review_status === 'pending').length;
  // Approving alone leaves the reference as it is, so the same change comes back with the next run.
  const toPromote = runId && undecided === 0 ? visible.filter((r) => r.review_status === 'approved' && !ineligibleReason(r) && !isCurrentReference(r) && (r.head_revision ?? 0) <= r.reference_revision) : [];
  const selectedOutside = selected.size - [...selected].filter((id) => byId.has(id)).length;
  const listW = wide ? listWidth : Math.min(listWidth, 264);

  const onFilter = (f: Partial<Filters>) => {
    if (f.search !== undefined) setSearch(f.search);
    if (f.sort !== undefined) setSort(f.sort);
    if (f.quick !== undefined) setQuick(f.quick);
    if (f.viewport !== undefined) setViewport(f.viewport);
    if (f.minPct !== undefined) setMinPct(f.minPct);
    if (f.quick !== undefined || f.viewport !== undefined || f.minPct !== undefined) setOffset(0);
  };
  const messages = (error || notice) && (
    <div className="space-y-1 px-3 pt-2">
      {error && <Notice tone="bad" onDismiss={() => setError(null)}>{error}</Notice>}
      {notice && !error && <Notice tone="ok" action={undo?.text === notice && <Button size="sm" variant="link" className="text-current underline" title={phone ? undefined : 'Undo (Ctrl+Z)'} onClick={() => void undoDecision()}>Undo</Button>} onDismiss={() => setNotice(null)}>{notice}</Notice>}
    </div>
  );
  const decision = (
    <DecisionBar phone={phone} selected={selected.size} eligible={targetEligible.length} isNew={targetNew} blocked={targetBlocked} outside={Math.max(hiddenSelected, selectedOutside)}
      info={toPromote.length > 0 ? <><span>All decided, not yet promoted.</span><Button size="sm" variant="link" onClick={() => setPromote({ ids: toPromote.map((r) => r.id), approveFirst: false })}>Promote {toPromote.length} approved</Button></>
        : !phone && <span>{undecided ? `${undecided} left to decide` : 'Everything in this list is decided'}</span>}
      onClear={() => setSelected(new Set())} onReject={() => void reject()} onDefer={showGrid ? undefined : deferNext} onApprove={() => void decide('approved')} onPromote={openPromote} />
  );
  const size = active && sizeChange(active);
  const facts = active && (
    <>
      <StatusBadge status={statusOf(active)} />
      <dl className="flex min-w-0 flex-wrap gap-x-3 text-sm text-muted">
        <Fact label="Viewport" value={`${active.viewport} · ${active.width ?? '–'}×${active.height ?? '–'}`} />
        {!!active.mismatch_pct && <Fact label="Changed" value={`${active.mismatch_pct.toFixed(2)}% changed`} strong />}
        {size && <Fact label="Size change" value={size} strong />}
        {active.reference_sha256 && <Fact label="Reference" value={`against r${active.reference_revision}`} />}
        {active.branch && <Fact label="Branch" value={active.branch} />}
      </dl>
    </>
  );

  const gridView = showGrid && (
    <CaptureGrid title={quick === 'missing' ? 'New screenshots' : QUICK.find((q) => q.id === quick)?.label ?? 'Captures'} rows={gridOrder(visible)} loaded={loaded} total={total} offset={offset} onOffset={setOffset}
      selected={selected} onToggle={toggleOne} onSelect={(ids) => setSelected(new Set(ids))} onOpen={(id) => open(id, true)} onList={() => setGrid(false)} messages={messages}
      decision={selected.size > 0 && decision} />
  );

  return (
    <div className={`flex h-full min-h-0 ${fullscreen ? 'fixed inset-0 z-40 bg-canvas' : 'relative'}`}>
      <h1 className="sr-only">Review</h1>
      {gridView}
      {showList && (
        <section aria-label="Captures" style={{ width: phone ? '100%' : listW }} className="flex shrink-0 flex-col bg-canvas">
          {phone && messages}
          <CaptureList filters={{ quick, viewport, minPct, sort, search }} onFilter={onFilter} searchRef={searchRef} listRef={listRef}
            viewports={[...new Set(['desktop', 'tablet', 'mobile', ...rows.map((r) => r.viewport), ...(viewport ? [viewport] : [])])]}
            onScroll={(scroll) => setListView((v) => ({ ...v, scroll }))} windowed={windowed} height={entries.height} rowsLoaded={loaded ? rows.length : null}
            visible={visible} total={total} decided={toDecide.length - undecided} toDecide={toDecide.length} runId={runId} onAllRuns={() => { clearTimeout(urlTimer.current); setRunId(null); navigate('/review'); }}
            offset={offset} onOffset={setOffset} selected={selected} activeId={phone ? null : activeId} collapsed={collapsed} multiBrowser={multiBrowser}
            onToggleCollapsed={(key) => setCollapsed((c) => { const n = new Set(c); if (n.has(key)) n.delete(key); else n.add(key); return n; })}
            onToggleGroup={toggleGroup} onCheckbox={onCheckbox} onOpen={onRowClick} onSelectAll={selectAllEligible} onGrid={() => { clearTimeout(urlTimer.current); setGrid(true); navigate(`/review${runId ? `?runId=${runId}` : ''}`); }} />
          {phone && selected.size > 0 && decision}
        </section>
      )}

      {showList && wide && (
        <ResizeHandle label="Resize capture list" value={listWidth} min={240} max={640} step={20} onChange={setListWidth}
          fromPointer={(e) => { const startX = e.clientX; return (x) => listWidth + x - startX; }} />
      )}

      {showCapture && (
        <section aria-label="Comparison" className="flex min-w-0 flex-1 flex-col bg-canvas md:border-l md:border-line">
          {/* Read out by screen readers: the result of an action, and which capture is open now. */}
          <p role="status" className="sr-only">{notice} {active && `${active.scenario_name}, ${active.key}, ${active.viewport}, ${statusLabel(statusOf(active))}, ${activeIndexLabel(allOrder, active.id)}`}</p>
          {messages}

          {active ? (
            <>
              <header className="shrink-0 px-3 pb-1 pt-2">
                <div className="flex items-center gap-x-3 gap-y-1">
                  {(phone || grid) && <IconButton icon="chevronLeft" label={grid ? 'Back to the grid' : 'Back to the list'} onClick={() => navigate(`/review${runId ? `?runId=${runId}` : ''}`)} className="-ml-2" />}
                  <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
                    {/* A line each, so a long scenario name never costs the checkpoint its room. */}
                    <h2 className={cx('min-w-0 max-w-full leading-tight', phone && 'flex-1')} title={`${active.scenario_name} / ${active.key}`}>
                      <span className="block truncate text-xs text-muted">{active.scenario_name}</span>
                      <span className="sr-only"> / </span>
                      <span className="block truncate font-semibold md:text-lg">{active.key}</span>
                    </h2>
                    {!phone && facts}
                  </div>
                  <div className="flex shrink-0 items-center">
                    <span className="mr-1 text-sm text-muted">{activeIndexLabel(allOrder, active.id)}</span>
                    <IconButton icon="chevronLeft" label="Previous capture" title="Previous (k)" onClick={() => moveActive(-1, false)} />
                    <IconButton icon="chevronRight" label="Next capture" title="Next (j)" onClick={() => moveActive(1, false)} />
                    {!phone && <IconButton icon="panel" label="Details" title="Details (i)" aria-pressed={wide ? detailsPinned : undefined} onClick={toggleDetails} />}
                    {fullscreen && !phone && <Button size="sm" onClick={() => setFullscreen(false)}>Exit full screen</Button>}
                    <Menu iconOnly="more" label="More actions" items={[
                      ...(phone ? [{ label: 'Details', onSelect: toggleDetails }] : []),
                      { label: 'Edit script', keys: phone ? undefined : 'e', onSelect: () => openScript(active) },
                      { label: 'UI clean-up prompt', keys: phone ? undefined : 'u', onSelect: () => setUiPromptFor(active) },
                      ...(phone ? [] : [{ label: fullscreen ? 'Exit full screen' : 'Full screen', keys: 'f', onSelect: () => setFullscreen((f) => !f) }]),
                      ...(active.current_sha256 && active.width ? [{ label: 'Ignore part of this page', onSelect: () => draw(active.id) }] : []),
                      { label: 'Limits and setting aside', onSelect: () => setSettingsFor(active) },
                      'separator' as const,
                      { label: 'Go to the next capture after a decision', checked: guided, onSelect: () => setGuided(!guided) },
                      ...(phone ? [] : [{ label: 'Keyboard shortcuts', keys: '?', onSelect: () => setHelp(true) }]),
                    ]} />
                  </div>
                </div>
                {phone && <div className="flex flex-wrap items-center gap-x-3 pb-1">{facts}</div>}
                {/* These bear on the decision, so they stay in view and are not moved to the details. */}
                <div className="mt-1 space-y-1 empty:hidden">
                  {!drawing && <ChangeSummary c={active} detail={detail} region={region} onDetails={openDetails} />}
                  {active.superseded && <Notice tone="info">From before a retry of its run. The retry counts instead, so this one cannot be approved.</Notice>}
                  {active.aside && <Notice tone="info">Set aside until {active.aside.until} by {active.aside.by}: {active.aside.reason}. This capture does not count in its run.</Notice>}
                  {active.status === 'unstable' && <Notice tone="warn">Unstable: {active.unstable_reason}. {detail?.stability.elements?.[0] && <>Most likely <b className="font-medium">{detail.stability.elements[0].element}</b>: {detail.stability.elements[0].cause}. </>}It cannot be promoted. Fix the page or script rather than raising thresholds.</Notice>}
                  {(active.status === 'script_failure' || active.status === 'infra_failure') && <Notice tone="bad">{active.item_error}</Notice>}
                  {!isCurrentReference(active) && active.head_revision !== null && active.head_revision > active.reference_revision && (
                    <Notice tone="warn">Historical result: this was compared with r{active.reference_revision}, but the current reference is r{active.head_revision}, so it may no longer apply.</Notice>
                  )}
                  {!!detail?.environment_changes?.length && !detail.environment_changes.every((x) => x.startsWith('browser:')) && <Notice tone="warn">Made in another environment than the reference: {detail.environment_changes.join('; ')}. Part of the difference may come from that.</Notice>}
                  {detail?.browser_version && detail.reference_browser_version && detail.browser_version !== detail.reference_browser_version && (
                    <Notice tone="warn">The browser changed since the reference was made ({detail.reference_browser_version}, now {detail.browser_version}). Small differences in text or edges may come from that.</Notice>
                  )}
                  {!active.reference_sha256 && active.status !== 'unstable' && !isCurrentReference(active) && <Notice tone="info">No reference yet. Promote this capture to make it the one that future runs are compared with.</Notice>}
                  {isCurrentReference(active) && active.reference_revision !== active.head_revision && <Notice tone="ok">This capture is the current reference (r{active.head_revision}).</Notice>}
                  {!drawing && sameChange.length > 1 && sameChange.some((r) => r.id === active.id) && !sameChange.every((r) => selected.has(r.id)) && (
                    <Notice tone="info" action={<Button size="sm" variant="link" onClick={() => setSelected(new Set(sameChange.map((r) => r.id)))}>Select all {sameChange.length}</Button>}>
                      Exactly the same change appears in {plural(sameChange.length - 1, 'other capture')} in this list.
                    </Notice>
                  )}
                </div>
              </header>

              {drawing && <IgnoreAreas c={active} draft={draft} onDraft={setDraft} areas={ignored} onAreas={setIgnored} onClose={() => draw(null)} onError={setError} />}
              <Toolbar drawing={drawing} phone={phone} mode={eff} hasRef={hasRef} onMode={setMode} fit={zoom.fit} scale={scale} onZoom={zoomTo} maskView={maskView} onMaskView={setMaskView}
                regions={active.regions.length} onRegion={regionNav} opacity={opacity} onOpacity={setOpacity} split={split} onSplit={setSplit} />
              <div className="flex min-h-0 flex-1">
                <div ref={boxRef} className="flex min-h-0 min-w-0 flex-1 px-3 pb-2">
                  <Stage key={active.id} c={active} mode={eff} scale={scale} fitScale={fitScale} onScaleChange={(s) => zoomTo('custom', s)}
                    regionCmd={regionCmd} onRegion={setRegion} opacity={opacity} split={split} onSplit={setSplit} paneSplit={paneSplit} onPaneSplit={setPaneSplit} maskView={maskView}
                    drawing={drawing ? { areas: ignored, draft, onDraft: setDraft } : null} />
                </div>
                {wide && detailsPinned && <aside aria-label="Details" className="w-80 shrink-0 overflow-auto border-l border-line"><DetailsPanel c={active} detail={detail} onShow={showArea} onEditScript={() => openScript(active)} onMask={(sel) => void maskElement(active, sel)} /></aside>}
              </div>
              {!drawing && decision}
            </>
          ) : (
            <div ref={boxRef} className="flex min-h-0 flex-1 items-center justify-center">
              {loaded && <EmptyState title={rows.length ? 'No capture is open' : 'Nothing to review here'} action={phone && <Button onClick={() => navigate('/review')}>Back to the list</Button>}>
                {rows.length ? 'Choose a capture from the list to compare it.' : 'Runs produce captures. Change the filters, or start a run from a project.'}</EmptyState>}
            </div>
          )}
        </section>
      )}

      {detailsSheet && active && <Sheet title="Details" onClose={() => setDetailsSheet(false)}><DetailsPanel c={active} detail={detail} onShow={showArea} onEditScript={() => openScript(active)} onMask={(sel) => void maskElement(active, sel)} /></Sheet>}
      {settingsFor && <CheckpointDialog c={settingsFor} onClose={() => setSettingsFor(null)} onSaved={(m) => { setSettingsFor(null); setError(null); setNotice(m); }} />}
      {uiPromptFor && (
        <UiPromptDialog captureId={uiPromptFor.id} title={`${uiPromptFor.scenario_name} / ${uiPromptFor.key} (${uiPromptFor.viewport})`}
          screenshotSha={uiPromptFor.current_sha256} onClose={() => setUiPromptFor(null)} />
      )}
      {promote && (
        <PromoteDialog captureIds={promote.ids} approveFirst={promote.approveFirst} onClose={() => setPromote(null)}
          onDone={(n, ids) => {
            setPromote(null);
            setSelected(new Set());
            setUndo(null);
            onDecided();
            setNotice(`Promoted ${plural(n, 'reference')}`);
            advance(new Set(ids));
            void load();
          }} />
      )}
      {help && <ShortcutHelp enabled={singleKeys} onEnable={setSingleKeys} onClose={() => setHelp(false)} />}
    </div>
  );
}

/** One fact in the header. Its name is for screen readers: the value explains itself to everyone else. */
function Fact({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return <div className={strong ? 'font-medium text-fg' : undefined}><dt className="sr-only">{label}</dt><dd className="truncate">{value}</dd></div>;
}
