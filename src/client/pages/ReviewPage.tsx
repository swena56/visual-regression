import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, artifactUrl } from '../lib/api';
import { Badge } from './RunsPage';

interface CaptureRow {
  id: string; run_id: string; status: string; review_status: string; review_comment: string; viewport: string;
  browser_key: string; reference_revision: number; current_sha256: string | null; reference_sha256: string | null;
  diff_sha256: string | null; width: number | null; height: number | null; reference_width: number | null;
  reference_height: number | null; mismatch_pixels: number | null; mismatch_pct: number | null;
  masked_mismatch_pixels: number | null; regions: { x: number; y: number; width: number; height: number }[];
  duration_ms: number | null; key: string; scenario_id: string; scenario_name: string; tags: string[];
  project_name: string; item_error: string | null; unstable_reason: string | null; created_at: string;
}
interface PreviewRow {
  captureId: string; scenarioName: string; captureKey: string; viewport: string; status: string; eligible: boolean;
  reasons: string[]; expectedRevision: number; currentReferenceRevision: number; currentReferenceSha256: string | null; proposedSha256: string | null;
  mismatchPct: number | null; scriptRevision: string | null;
}

type Mode = 'side' | 'three' | 'overlay' | 'slider' | 'blink';
const MODES: { id: Mode; label: string; key: string }[] = [
  { id: 'side', label: 'Side by side', key: '1' },
  { id: 'three', label: 'Three panel', key: '2' },
  { id: 'overlay', label: 'Overlay', key: '3' },
  { id: 'slider', label: 'Slider', key: '4' },
  { id: 'blink', label: 'Blink', key: '5' },
];
const PAGE = 100;

export function ReviewPage({ initialRunId, navigate }: { initialRunId: string | null; navigate: (to: string) => void }) {
  const [runId, setRunId] = useState<string | null>(initialRunId);
  const [status, setStatus] = useState('');
  const [reviewStatus, setReviewStatus] = useState('');
  const [viewport, setViewport] = useState('');
  const [minPct, setMinPct] = useState('');
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState<CaptureRow[]>([]);
  const [total, setTotal] = useState(0);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [showPromote, setShowPromote] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => { setRunId(initialRunId); setOffset(0); }, [initialRunId]);

  const load = useCallback(() => {
    const q = new URLSearchParams({ limit: String(PAGE), offset: String(offset) });
    if (runId) q.set('runId', runId);
    if (status) q.set('status', status);
    if (reviewStatus) q.set('reviewStatus', reviewStatus);
    if (viewport) q.set('viewport', viewport);
    if (minPct) q.set('minMismatchPct', minPct);
    return api<{ total: number; items: CaptureRow[] }>(`/api/captures?${q}`).then((r) => {
      setRows(r.items);
      setTotal(r.total);
      setActiveId((cur) => (cur && r.items.some((x) => x.id === cur) ? cur : r.items[0]?.id ?? null));
    }).catch((e) => setError(e.message));
  }, [runId, status, reviewStatus, viewport, minPct, offset]);

  useEffect(() => { load(); }, [load]);

  const active = rows.find((r) => r.id === activeId) ?? null;
  const activeIndex = rows.findIndex((r) => r.id === activeId);
  const step = (d: number) => {
    if (!rows.length) return;
    const i = Math.min(rows.length - 1, Math.max(0, activeIndex + d));
    setActiveId(rows[i].id);
  };

  const toggle = (id: string) => setSelected((cur) => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const review = async (decision: 'approved' | 'rejected' | 'pending', comment = '') => {
    const ids = selected.size && selected.has(activeId ?? '') ? [...selected] : activeId ? [activeId] : [];
    if (!ids.length) return;
    try {
      await api('/api/captures/review', { body: { captureIds: ids, decision, comment } });
      setNotice(`${decision} ${ids.length} capture(s)`);
      load();
    } catch (e) { setError((e as Error).message); }
  };

  const rejectWithComment = () => {
    const comment = window.prompt('Why is this change unexpected? (comment is stored with the review)');
    if (comment !== null) review('rejected', comment);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('input, textarea, select')) return;
      if (showPromote) return;
      if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); step(1); }
      else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); step(-1); }
      else if (e.key === 'a') review('approved');
      else if (e.key === 'r') rejectWithComment();
      else if (e.key === 'x' && activeId) toggle(activeId);
      else if (e.key === 'p') setShowPromote(true);
      else if (e.key === 'f') setFullscreen((f) => !f);
      else if (/^[1-5]$/.test(e.key)) setMode(MODES[Number(e.key) - 1].id);
      else if (e.key === 'Escape') setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const [mode, setMode] = useState<Mode>(() => (localStorage.getItem('vr.mode') as Mode) || 'side');
  useEffect(() => { localStorage.setItem('vr.mode', mode); }, [mode]);

  const chosen = useMemo(() => rows.filter((r) => selected.has(r.id)), [rows, selected]);

  return (
    <div className={`flex h-full ${fullscreen ? 'fixed inset-0 z-50 bg-white dark:bg-slate-950' : ''}`}>
      <section className="flex w-80 shrink-0 flex-col border-r border-slate-200 dark:border-slate-800">
        <div className="space-y-2 border-b border-slate-200 p-2 text-xs dark:border-slate-800">
          <div className="grid grid-cols-2 gap-1">
            <select value={status} onChange={(e) => { setStatus(e.target.value); setOffset(0); }} className="rounded border border-slate-300 bg-transparent px-1 py-1 dark:border-slate-700">
              <option value="">Any status</option>
              {['visual_change', 'missing_reference', 'unstable', 'passed', 'script_failure', 'infra_failure'].map((s) => <option key={s} value={s}>{s.replace(/_/g, ' ')}</option>)}
            </select>
            <select value={reviewStatus} onChange={(e) => { setReviewStatus(e.target.value); setOffset(0); }} className="rounded border border-slate-300 bg-transparent px-1 py-1 dark:border-slate-700">
              <option value="">Any review</option>
              {['pending', 'approved', 'rejected', 'promoted'].map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <select value={viewport} onChange={(e) => { setViewport(e.target.value); setOffset(0); }} className="rounded border border-slate-300 bg-transparent px-1 py-1 dark:border-slate-700">
              <option value="">Any viewport</option>
              {['desktop', 'tablet', 'mobile'].map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            <input value={minPct} onChange={(e) => { setMinPct(e.target.value); setOffset(0); }} placeholder="Min diff %" type="number" min="0" step="0.01"
              className="rounded border border-slate-300 bg-transparent px-1 py-1 dark:border-slate-700" />
          </div>
          {runId && (
            <div className="flex items-center justify-between rounded bg-blue-50 px-2 py-1 dark:bg-slate-800">
              <span className="mono truncate">run {runId.slice(0, 8)}</span>
              <button onClick={() => { setRunId(null); navigate('/review'); }} className="text-blue-600">all runs</button>
            </div>
          )}
          <div className="flex items-center justify-between text-slate-500">
            <span>{total} capture(s)</span>
            <span className="space-x-2">
              <button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} className="disabled:opacity-30">Prev</button>
              <button disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)} className="disabled:opacity-30">Next</button>
            </span>
          </div>
        </div>
        <ul className="flex-1 overflow-auto">
          {rows.map((r) => (
            <li key={r.id} onClick={() => setActiveId(r.id)}
              className={`flex cursor-pointer items-center gap-2 border-b border-slate-100 px-2 py-1.5 dark:border-slate-900 ${activeId === r.id ? 'bg-blue-50 dark:bg-slate-800' : 'hover:bg-slate-50 dark:hover:bg-slate-900'}`}>
              <input type="checkbox" checked={selected.has(r.id)} onChange={() => toggle(r.id)} onClick={(e) => e.stopPropagation()} aria-label="select for promotion" />
              <img src={artifactUrl(r.current_sha256) ?? undefined} loading="lazy" alt="" className="h-10 w-14 shrink-0 rounded border border-slate-200 object-cover dark:border-slate-700" />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium">{r.scenario_name} · {r.key}</div>
                <div className="flex items-center gap-1 text-[11px] text-slate-500">
                  <Badge status={r.status} /> <span>{r.viewport}</span>
                  {r.mismatch_pct !== null && <span>· {r.mismatch_pct.toFixed(2)}%</span>}
                  {r.review_status !== 'pending' && <span>· {r.review_status}</span>}
                </div>
              </div>
            </li>
          ))}
          {rows.length === 0 && <li className="p-3 text-slate-500">No captures match these filters.</li>}
        </ul>
        <div className="flex items-center justify-between border-t border-slate-200 p-2 text-xs dark:border-slate-800">
          <span>{selected.size} selected</span>
          <div className="space-x-2">
            <button onClick={() => setSelected(new Set(rows.filter((r) => r.status !== 'passed').map((r) => r.id)))} className="text-blue-600">Select changed</button>
            <button onClick={() => setSelected(new Set())} className="text-blue-600">Clear</button>
            <button disabled={!selected.size} onClick={() => setShowPromote(true)} className="rounded bg-emerald-600 px-2 py-1 text-white disabled:opacity-40">Promote…</button>
          </div>
        </div>
      </section>

      <section className="flex min-w-0 flex-1 flex-col">
        {error && <div className="m-2 rounded border border-red-300 bg-red-50 p-2 text-xs text-red-800 dark:bg-red-950 dark:text-red-200" onClick={() => setError(null)}>{error}</div>}
        {notice && <div className="mx-2 mt-2 text-xs text-emerald-700 dark:text-emerald-300">{notice}</div>}
        {active ? (
          <Viewer capture={active} mode={mode} setMode={setMode} onFullscreen={() => setFullscreen((f) => !f)} fullscreen={fullscreen}
            onApprove={() => review('approved')} onReject={rejectWithComment} onPromoteOne={() => { setSelected(new Set([active.id])); setShowPromote(true); }}
            onPrev={() => step(-1)} onNext={() => step(1)} selected={selected.has(active.id)} onToggle={() => toggle(active.id)} />
        ) : (
          <p className="p-6 text-slate-500">Select a capture to compare it. Runs produce captures; they appear here once executed.</p>
        )}
        <p className="border-t border-slate-200 px-3 py-1 text-[11px] text-slate-500 dark:border-slate-800">
          j/k move · x select · a approve · r reject · p promote · 1–5 modes · f fullscreen · n next changed region
        </p>
      </section>

      {showPromote && (
        <PromoteDialog captureIds={chosen.length ? chosen.map((c) => c.id) : activeId ? [activeId] : []}
          onClose={() => setShowPromote(false)}
          onDone={(n) => { setShowPromote(false); setSelected(new Set()); setNotice(`Promoted ${n} reference(s)`); load(); }} />
      )}
    </div>
  );
}

function Viewer({ capture: c, mode, setMode, onFullscreen, fullscreen, onApprove, onReject, onPromoteOne, onPrev, onNext, selected, onToggle }: {
  capture: CaptureRow; mode: Mode; setMode: (m: Mode) => void; onFullscreen: () => void; fullscreen: boolean;
  onApprove: () => void; onReject: () => void; onPromoteOne: () => void; onPrev: () => void; onNext: () => void;
  selected: boolean; onToggle: () => void;
}) {
  const [zoom, setZoom] = useState<'fit' | 'actual'>('fit');
  const [opacity, setOpacity] = useState(50);
  const [split, setSplit] = useState(50);
  const [blinkOn, setBlinkOn] = useState(false);
  const [regionIndex, setRegionIndex] = useState(0);
  const scrollers = useRef<HTMLDivElement[]>([]);
  const curImg = useRef<HTMLImageElement | null>(null);

  useEffect(() => {
    if (mode !== 'blink') return;
    const t = setInterval(() => setBlinkOn((b) => !b), 600);
    return () => clearInterval(t);
  }, [mode]);

  useEffect(() => { setRegionIndex(0); }, [c.id]);

  // Keyboard: n jumps to the next changed region.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select')) return;
      if (e.key === 'n' && c.regions.length) {
        const next = (regionIndex + 1) % c.regions.length;
        setRegionIndex(next);
        const region = c.regions[next];
        const img = curImg.current;
        const scale = img && img.naturalWidth ? img.clientWidth / img.naturalWidth : 1;
        const s = scrollers.current[0];
        if (s) s.scrollTo({ top: Math.max(0, region.y * scale - 80), left: Math.max(0, region.x * scale - 80), behavior: 'smooth' });
      }
      if (e.key === 'z') setZoom((z) => (z === 'fit' ? 'actual' : 'fit'));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [c.regions, regionIndex, c.id]);

  // Synchronized scrolling across panels.
  const syncScroll = (src: HTMLDivElement) => {
    for (const s of scrollers.current) {
      if (s && s !== src) { s.scrollTop = src.scrollTop; s.scrollLeft = src.scrollLeft; }
    }
  };

  const ref = artifactUrl(c.reference_sha256);
  const cur = artifactUrl(c.current_sha256);
  const diff = artifactUrl(c.diff_sha256);
  const imgClass = zoom === 'fit' ? 'max-h-full max-w-full object-contain' : 'max-w-none';
  const panel = (label: string, src: string | null, extra?: string, imgRef?: boolean, idx?: number) => (
    <div className="flex min-w-0 flex-1 flex-col">
      <div className="px-2 py-1 text-xs font-medium text-slate-500">{label}</div>
      <div ref={(el) => { if (el && idx !== undefined) scrollers.current[idx] = el; }} onScroll={(e) => syncScroll(e.currentTarget)}
        className="checker relative flex-1 overflow-auto rounded border border-slate-200 dark:border-slate-800">
        {src ? <img ref={imgRef ? curImg : undefined} src={src} alt={label} className={`${imgClass} ${extra ?? ''}`} /> :
          <div className="p-6 text-slate-500">No image</div>}
      </div>
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="space-y-1 border-b border-slate-200 p-3 dark:border-slate-800">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-semibold">{c.scenario_name} · <span className="mono">{c.key}</span></h2>
          <Badge status={c.status} />
          <span className="text-xs text-slate-500">review: {c.review_status}</span>
          <div className="ml-auto flex gap-1">
            <button onClick={onPrev} className="rounded border border-slate-300 px-2 py-0.5 text-xs dark:border-slate-700">◀ prev</button>
            <button onClick={onNext} className="rounded border border-slate-300 px-2 py-0.5 text-xs dark:border-slate-700">next ▶</button>
            <button onClick={onFullscreen} className="rounded border border-slate-300 px-2 py-0.5 text-xs dark:border-slate-700">{fullscreen ? 'Exit full screen' : 'Full screen'}</button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600 dark:text-slate-300">
          <span>{c.viewport} · {c.browser_key}</span>
          <span>{c.width ?? '–'}×{c.height ?? '–'}{c.reference_width && (c.reference_width !== c.width || c.reference_height !== c.height) ? ` (reference ${c.reference_width}×${c.reference_height})` : ''}</span>
          <span>reference r{c.reference_revision}</span>
          <span>{c.mismatch_pixels ?? '–'} px differ{c.mismatch_pct !== null ? ` (${c.mismatch_pct.toFixed(3)}%)` : ''}</span>
          {c.masked_mismatch_pixels !== null && <span>masked: {c.masked_mismatch_pixels} px</span>}
          <span>{c.regions.length} changed region(s)</span>
          <span>{c.duration_ms ?? '–'} ms</span>
        </div>
        {c.status === 'unstable' && <p className="text-xs text-amber-700 dark:text-amber-300">Unstable: {c.unstable_reason}. Not promotable. Fix the page or script rather than raising thresholds.</p>}
        {c.status === 'script_failure' || c.status === 'infra_failure' ? <p className="text-xs text-red-600">{c.item_error}</p> : null}
        {c.status === 'missing_reference' && <p className="text-xs text-blue-700 dark:text-blue-300">No reference yet. Promoting this capture creates the first baseline.</p>}
      </header>

      <div className="flex flex-wrap items-center gap-2 border-b border-slate-200 p-2 text-xs dark:border-slate-800">
        <div className="flex overflow-hidden rounded border border-slate-300 dark:border-slate-700">
          {MODES.map((m) => (
            <button key={m.id} onClick={() => setMode(m.id)} title={`Shortcut ${m.key}`}
              className={`px-2 py-1 ${mode === m.id ? 'bg-blue-600 text-white' : ''}`}>{m.label}</button>
          ))}
        </div>
        <div className="flex overflow-hidden rounded border border-slate-300 dark:border-slate-700">
          <button onClick={() => setZoom('fit')} className={`px-2 py-1 ${zoom === 'fit' ? 'bg-slate-200 dark:bg-slate-700' : ''}`}>Fit</button>
          <button onClick={() => setZoom('actual')} className={`px-2 py-1 ${zoom === 'actual' ? 'bg-slate-200 dark:bg-slate-700' : ''}`}>100%</button>
        </div>
        {mode === 'overlay' && <label className="flex items-center gap-2">Opacity <input type="range" min="0" max="100" value={opacity} onChange={(e) => setOpacity(Number(e.target.value))} /></label>}
        {mode === 'slider' && <label className="flex items-center gap-2">Split <input type="range" min="0" max="100" value={split} onChange={(e) => setSplit(Number(e.target.value))} /></label>}
        {c.regions.length > 0 && <span className="text-slate-500">Region {regionIndex + 1}/{c.regions.length} (press n)</span>}
        <div className="ml-auto flex items-center gap-2">
          <label className="flex items-center gap-1"><input type="checkbox" checked={selected} onChange={onToggle} /> select</label>
          <button onClick={onReject} className="rounded border border-red-400 px-2 py-1 text-red-700 dark:text-red-300">Reject…</button>
          <button onClick={onApprove} className="rounded border border-slate-400 px-2 py-1">Approve</button>
          <button onClick={onPromoteOne} disabled={c.status === 'passed' || c.status === 'unstable' || c.status === 'script_failure' || c.status === 'infra_failure' || c.review_status === 'promoted'}
            className="rounded bg-emerald-600 px-2 py-1 text-white disabled:opacity-40">Promote this</button>
        </div>
      </div>

      <div className="flex min-h-0 flex-1 gap-2 p-2">
        {mode === 'side' && (<>
          {panel('Reference', ref, undefined, false, 0)}
          {panel('Current', cur, undefined, true, 1)}
        </>)}
        {mode === 'three' && (<>
          {panel('Reference', ref, undefined, false, 0)}
          {panel('Current', cur, undefined, true, 1)}
          {panel('Difference', diff, undefined, false, 2)}
        </>)}
        {mode === 'overlay' && (
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="px-2 py-1 text-xs font-medium text-slate-500">Overlay: reference ↔ current</div>
            <div ref={(el) => { if (el) scrollers.current[0] = el; }} className="checker relative flex-1 overflow-auto rounded border border-slate-200 dark:border-slate-800">
              <div className="relative inline-block">
                {ref && <img src={ref} alt="reference" className={imgClass.replace('max-h-full max-w-full object-contain', '')} />}
                {cur && <img ref={curImg} src={cur} alt="current" className="absolute left-0 top-0" style={{ opacity: opacity / 100 }} />}
              </div>
            </div>
          </div>
        )}
        {mode === 'slider' && (
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="px-2 py-1 text-xs font-medium text-slate-500">Drag the divider · reference left, current right</div>
            <div ref={(el) => { if (el) scrollers.current[0] = el; }} className="checker relative flex-1 overflow-auto rounded border border-slate-200 dark:border-slate-800">
              <div className="relative inline-block select-none"
                onPointerDown={(e) => {
                  const box = e.currentTarget.getBoundingClientRect();
                  const move = (ev: PointerEvent) => setSplit(Math.min(100, Math.max(0, ((ev.clientX - box.left) / box.width) * 100)));
                  const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
                  window.addEventListener('pointermove', move);
                  window.addEventListener('pointerup', up);
                  move(e.nativeEvent);
                }}>
                {ref && <img src={ref} alt="reference" draggable={false} />}
                {cur && <img ref={curImg} src={cur} alt="current" draggable={false} className="absolute left-0 top-0"
                  style={{ clipPath: `inset(0 ${100 - split}% 0 0)` }} />}
                <div className="absolute inset-y-0 w-0.5 cursor-ew-resize bg-blue-500" style={{ left: `${split}%` }} />
              </div>
            </div>
          </div>
        )}
        {mode === 'blink' && (
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="px-2 py-1 text-xs font-medium text-slate-500">Blinking: {blinkOn ? 'current' : 'reference'}</div>
            <div ref={(el) => { if (el) scrollers.current[0] = el; }} className="checker relative flex-1 overflow-auto rounded border border-slate-200 dark:border-slate-800">
              {(blinkOn ? cur : ref) ? <img ref={curImg} src={(blinkOn ? cur : ref) ?? undefined} alt="" className={imgClass} /> : <div className="p-6 text-slate-500">No image</div>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function PromoteDialog({ captureIds, onClose, onDone }: { captureIds: string[]; onClose: () => void; onDone: (n: number) => void }) {
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<{ captureId: string; reason: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadPreview = useCallback(() => {
    api<{ items: PreviewRow[] }>('/api/promotions/preview', { body: { captureIds } })
      .then((r) => setPreview(r.items)).catch((e) => setError(e.message));
  }, [captureIds.join(',')]);
  useEffect(() => { loadPreview(); }, [loadPreview]);

  const eligible = (preview ?? []).filter((p) => p.eligible);
  const excluded = (preview ?? []).filter((p) => !p.eligible);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await api('/api/promotions', {
        body: { items: eligible.map((p) => ({ captureId: p.captureId, expectedRevision: p.expectedRevision })), comment },
      });
      onDone(eligible.length);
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

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-6" role="dialog" aria-modal="true">
      <div className="flex max-h-[85vh] w-full max-w-4xl flex-col rounded-lg bg-white shadow-xl dark:bg-slate-900">
        <header className="border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <h2 className="font-semibold">Promote to reference</h2>
          <p className="text-xs text-slate-500">Only the listed captures change. Each one replaces its reference as a new revision; previous revisions stay in history.</p>
        </header>
        <div className="flex-1 overflow-auto p-4 text-xs">
          {!preview && !error && <p>Checking eligibility…</p>}
          {preview && (
            <table className="w-full text-left">
              <thead className="text-[11px] uppercase text-slate-500">
                <tr><th className="py-1">Scenario · checkpoint</th><th>Viewport</th><th>Status</th><th>Reference</th><th>Will become</th><th>Result</th></tr>
              </thead>
              <tbody>
                {preview.map((p) => (
                  <tr key={p.captureId} className="border-t border-slate-200 dark:border-slate-800">
                    <td className="py-1.5">{p.scenarioName} · {p.captureKey}</td>
                    <td>{p.viewport}</td>
                    <td><Badge status={p.status} /></td>
                    <td className="mono">r{p.currentReferenceRevision}{p.currentReferenceSha256 ? ` ${p.currentReferenceSha256.slice(0, 8)}` : ''}</td>
                    <td className="mono">r{p.expectedRevision + 1}{p.proposedSha256 ? ` ${p.proposedSha256.slice(0, 8)}` : ''}</td>
                    <td>{p.eligible ? <span className="text-emerald-700 dark:text-emerald-300">ready</span> : <span className="text-red-600">{p.reasons.join('; ')}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {excluded.length > 0 && <p className="mt-3 text-amber-700 dark:text-amber-300">{excluded.length} capture(s) are excluded and will not be promoted.</p>}
          {conflict && conflict.length > 0 && (
            <ul className="mt-3 list-disc pl-5 text-red-600">{conflict.map((c) => <li key={c.captureId}>{c.reason}</li>)}</ul>
          )}
          {error && <p className="mt-3 text-red-600">{error}</p>}
        </div>
        <footer className="flex items-center gap-3 border-t border-slate-200 p-3 dark:border-slate-800">
          <input value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Approval comment (stored in reference history)"
            className="flex-1 rounded border border-slate-300 bg-transparent px-2 py-1.5 text-sm dark:border-slate-700" />
          <button onClick={onClose} className="rounded border border-slate-300 px-3 py-1.5 dark:border-slate-700">Cancel</button>
          <button onClick={confirm} disabled={busy || !eligible.length}
            className="rounded bg-emerald-600 px-3 py-1.5 text-white disabled:opacity-40">
            Promote {eligible.length} reference{eligible.length === 1 ? '' : 's'}
          </button>
        </footer>
      </div>
    </div>
  );
}
