import { useModal } from '../lib/modal';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { useLiveFrame } from '../lib/liveFrame';
import type { Step } from '../../shared/steps';

/** A live browser session the studio keeps open for picking and checking selectors. */
export interface LiveSession { id: string; environment: string; viewport: string; width: number; height: number }

export type SelectorCheck = { selector: string; count: number; visible: number } | { selector: string; error: string };

interface Candidate { selector: string; strategy: string; count: number; unique: boolean }
interface ElementInfo { tag: string; text: string; box: { x: number; y: number; width: number; height: number }; candidates: Candidate[]; selector: string }
interface SessionState { id: string; url: string; viewport: { name: string; width: number; height: number }; steps: Step[]; cursor: number }

/** Counts a selector's matches on the live page. */
export async function checkSelector(sessionId: string, selector: string): Promise<SelectorCheck> {
  const r = await api<{ count?: number; visible?: number; error?: string }>(`/api/recorder/sessions/${sessionId}/count`, { body: { selector } });
  return r.error !== undefined ? { selector, error: r.error } : { selector, count: r.count ?? 0, visible: r.visible ?? 0 };
}

/** Short text for a selector check, and whether it is a problem. */
export function describeCheck(c: SelectorCheck): { text: string; tone: 'ok' | 'warn' | 'bad' } {
  if ('error' in c) return { text: c.error, tone: 'bad' };
  if (c.count === 0) return { text: 'no match on the live page', tone: 'bad' };
  if (c.count === 1) return { text: c.visible ? 'unique on the live page' : 'unique, but not visible on the live page', tone: c.visible ? 'ok' : 'warn' };
  return { text: `matches ${c.count} elements on the live page (the first is used)`, tone: 'warn' };
}

export const CHECK_TONE = { ok: 'text-green-700 dark:text-green-400', warn: 'text-amber-700 dark:text-amber-300', bad: 'text-red-700 dark:text-red-300' } as const;

/**
 * Picks a selector by clicking an element on the live page. The session is kept by the studio after
 * the picker closes, so the next pick is instant and selector fields can be checked against it.
 */
export function SelectorPicker({ projectId, environments, viewports, defaultViewport, live, onLive, prepSteps, startPath, initial, title, onPick, onClose }: {
  projectId: string; environments: string[]; viewports: string[]; defaultViewport?: string;
  live: LiveSession | null; onLive: (s: LiveSession | null) => void;
  /** Steps before the one being edited; replaying them puts the page in the right state. */
  prepSteps: Step[];
  startPath: string; initial: string; title: string;
  onPick: (selector: string) => void; onClose: () => void;
}) {
  const modalRef = useModal<HTMLDivElement>();
  const [env, setEnv] = useState(live?.environment ?? environments[0] ?? '');
  const [viewport, setViewport] = useState(live?.viewport ?? (defaultViewport && viewports.includes(defaultViewport) ? defaultViewport : viewports[0] ?? ''));
  const [path, setPath] = useState(startPath);
  const [replay, setReplay] = useState(prepSteps.length > 0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [replayNote, setReplayNote] = useState<string | null>(null);
  const [mode, setMode] = useState<'inspect' | 'act'>('inspect');
  const [info, setInfo] = useState<ElementInfo | null>(null);
  const [typed, setTyped] = useState(initial);
  const [typedCheck, setTypedCheck] = useState<SelectorCheck | null>(null);
  const [url, setUrl] = useState('');
  const frame = useLiveFrame(live?.id ?? null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [scale, setScale] = useState(1);

  const fail = (e: unknown) => {
    if (e instanceof ApiError && e.status === 404) { onLive(null); setError('The live page session ended. Start a new one.'); return; }
    setError(e instanceof ApiError ? (e.body?.message ?? e.message) : (e as Error).message);
  };

  const start = async () => {
    setBusy('Opening the page…'); setError(null); setReplayNote(null);
    try {
      const s = await api<SessionState>('/api/recorder/sessions', {
        body: { projectId, environment: env, viewport, startPath: path, ...(replay && prepSteps.length ? { steps: prepSteps } : {}) },
      });
      await api(`/api/recorder/sessions/${s.id}/input`, { body: { type: 'mode', mode: 'inspect' } });
      setMode('inspect');
      setUrl(s.url);
      onLive({ id: s.id, environment: env, viewport, width: s.viewport.width, height: s.viewport.height });
      if (replay && prepSteps.length) {
        for (;;) {
          setBusy(`Replaying step ${s.cursor + 1} of ${prepSteps.length}…`);
          const r = await api<{ index: number; ok: boolean; detail: string; done: boolean; cursor: number }>(`/api/recorder/sessions/${s.id}/next`, { body: { skip: false } });
          s.cursor = r.cursor;
          if (!r.ok) { setReplayNote(`Step ${r.index + 1} failed while replaying: ${r.detail}. The page may not be in the expected state.`); break; }
          if (r.done) break;
        }
      }
    } catch (e) { fail(e); } finally { setBusy(null); }
  };

  const stop = async () => {
    // Clear the session first so the frame poller stops before the session is deleted.
    const old = live;
    onLive(null);
    setInfo(null);
    if (old) await api(`/api/recorder/sessions/${old.id}`, { method: 'DELETE' }).catch(() => undefined);
  };

  const input = (body: Record<string, unknown>) => api<any>(`/api/recorder/sessions/${live!.id}/input`, { body });

  const switchMode = async (m: 'inspect' | 'act') => {
    if (!live) return;
    try { await input({ type: 'mode', mode: m }); setMode(m); setInfo(null); } catch (e) { fail(e); }
  };

  const onFrameClick = async (e: React.MouseEvent<HTMLImageElement>) => {
    const img = imgRef.current;
    if (!img || !live) return;
    const r = img.getBoundingClientRect();
    const x = Math.round(((e.clientX - r.left) / r.width) * live.width);
    const y = Math.round(((e.clientY - r.top) / r.height) * live.height);
    setError(null);
    try {
      if (mode === 'inspect') {
        const res = await input({ type: 'inspect', x, y });
        setInfo(res.info ?? null);
        if (!res.info) setError('No element at that point.');
      } else {
        await input({ type: 'click', x, y });
        setInfo(null);
        frame.refreshNow();
        const s = await api<SessionState>(`/api/recorder/sessions/${live.id}`);
        setUrl(s.url);
      }
    } catch (err) { fail(err); }
  };

  const onWheel = (e: React.WheelEvent) => {
    if (!live) return;
    void input({ type: 'scroll', deltaY: Math.max(-5000, Math.min(5000, e.deltaY)) }).then(() => { setInfo(null); frame.refreshNow(); }).catch(fail);
  };

  const go = async () => {
    if (!live) return;
    try { const r = await input({ type: 'navigate', url }); setUrl(r.url); setInfo(null); frame.refreshNow(); } catch (e) { fail(e); }
  };

  // Check the typed selector against the live page as it changes.
  useEffect(() => {
    if (!live || !typed.trim()) { setTypedCheck(null); return; }
    const t = setTimeout(() => { checkSelector(live.id, typed.trim()).then(setTypedCheck).catch(() => setTypedCheck(null)); }, 300);
    return () => clearTimeout(t);
  }, [typed, live]);

  // Overlay scale: displayed image width over the page's CSS width.
  useEffect(() => {
    const img = imgRef.current;
    if (!img || !live) return;
    const measure = () => setScale(img.getBoundingClientRect().width / live.width);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(img);
    return () => ro.disconnect();
  }, [live, frame.src]);

  // Escape closes the picker (the dialogs' own handlers stop Escape before it gets here).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const use = (selector: string) => { onPick(selector); onClose(); };
  const field = 'mt-1 w-full rounded border border-slate-300 px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900';
  const typedView = typedCheck && typedCheck.selector === typed.trim() ? describeCheck(typedCheck) : null;

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-auto bg-black/50 p-4" ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Pick a selector">
      <div className={`mt-8 w-full rounded-lg bg-white p-4 shadow-xl dark:bg-slate-900 ${live ? 'max-w-6xl' : 'max-w-2xl'}`}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="font-semibold">{title}</h2>
          <button onClick={onClose} className="text-sm text-muted hover:text-slate-800 dark:hover:text-slate-200">Close</button>
        </div>

        {!live ? (
          <>
            <div className="grid gap-3 sm:grid-cols-3 text-sm">
              <label>Environment
                <select value={env} onChange={(e) => setEnv(e.target.value)} className={field}>
                  {environments.map((n) => <option key={n}>{n}</option>)}
                </select>
              </label>
              <label>Viewport
                <select value={viewport} onChange={(e) => setViewport(e.target.value)} className={field}>
                  {viewports.map((n) => <option key={n}>{n}</option>)}
                </select>
              </label>
              <label>Start path
                <input value={path} onChange={(e) => setPath(e.target.value)} className={field} />
              </label>
            </div>
            {prepSteps.length > 0 && (
              <label className="mt-3 flex items-start gap-2 text-sm">
                <input type="checkbox" className="mt-1" checked={replay} onChange={(e) => setReplay(e.target.checked)} />
                <span>Replay the {prepSteps.length === 1 ? 'step' : `${prepSteps.length} steps`} before this one first
                  <span className="block text-xs text-muted">So the page is in the state this step sees (signed in, menu open, and so on).</span></span>
              </label>
            )}
            <p className="mt-3 text-xs text-muted">The page stays open while the studio is open, so you can pick more selectors and the builder can check selector fields against it.</p>
            {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
            <div className="mt-4 flex justify-end gap-2">
              <button onClick={onClose} className="rounded border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700">Cancel</button>
              <button disabled={!!busy || !env || !viewport} onClick={start} className="rounded bg-blue-600 px-3 py-1.5 text-sm text-white disabled:opacity-40">{busy ?? 'Open live page'}</button>
            </div>
          </>
        ) : (
          <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_360px]">
            <div>
              <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
                {(['inspect', 'act'] as const).map((m) => (
                  <button key={m} onClick={() => switchMode(m)}
                    className={`rounded px-3 py-1.5 ${mode === m ? 'bg-blue-600 text-white' : 'border border-slate-300 dark:border-slate-700'}`}>
                    {m === 'inspect' ? 'Pick element' : 'Use the page'}
                  </button>
                ))}
                <form className="flex min-w-0 flex-1 gap-1" onSubmit={(e) => { e.preventDefault(); void go(); }}>
                  <input value={url} onChange={(e) => setUrl(e.target.value)} className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900" />
                  <button className="rounded border border-slate-300 px-2 text-xs dark:border-slate-700">Go</button>
                </form>
              </div>
              <div className="relative overflow-auto rounded border border-slate-300 bg-slate-100 dark:border-slate-700 dark:bg-slate-950" style={{ maxHeight: '62vh' }} onWheel={onWheel}>
                {frame.lost ? (
                  <p className="p-6 text-sm text-muted">The live view stopped. <button className="underline" onClick={stop}>Start a new session</button>.</p>
                ) : frame.src ? (
                  <div className="relative">
                    <img ref={imgRef} alt="Live page" src={frame.src} draggable={false} onClick={onFrameClick}
                      className={`block w-full select-none ${mode === 'inspect' ? 'cursor-crosshair' : 'cursor-pointer'}`} />
                    {info && mode === 'inspect' && (
                      <div className="pointer-events-none absolute border-2 border-blue-500 bg-blue-500/10"
                        style={{ left: info.box.x * scale, top: info.box.y * scale, width: info.box.width * scale, height: info.box.height * scale }} />
                    )}
                  </div>
                ) : (
                  <div className="flex w-full items-center justify-center text-sm text-muted" style={{ aspectRatio: `${live.width} / ${live.height}` }}>Loading live view…</div>
                )}
              </div>
              <p className="mt-1 text-xs text-muted">
                {mode === 'inspect' ? 'Click an element to see selectors for it. Nothing is clicked on the page.' : 'Clicks go to the page, to open menus or move to another screen. Switch back to pick.'}
                {' '}Live page: {live.environment} · {live.viewport}. <button className="underline" onClick={stop}>New session…</button>
              </p>
              {busy && <p className="mt-1 text-sm text-muted">{busy}</p>}
              {replayNote && <p className="mt-1 text-sm text-amber-700 dark:text-amber-300">{replayNote}</p>}
              {error && <p className="mt-1 text-sm text-red-600">{error}</p>}
            </div>

            <aside className="space-y-3 text-sm">
              <div>
                <div className="text-xs font-semibold uppercase text-muted">Selector</div>
                <div className="mt-1 flex gap-1">
                  <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Type or pick a selector" aria-label="Selector"
                    className="mono min-w-0 flex-1 rounded border border-slate-300 px-2 py-1 text-xs dark:border-slate-700 dark:bg-slate-900" />
                  <button disabled={!typed.trim()} onClick={() => use(typed.trim())} className="rounded bg-blue-600 px-2 text-xs text-white disabled:opacity-40">Use</button>
                </div>
                {typedView && <div className={`mt-1 text-xs ${CHECK_TONE[typedView.tone]}`}>{typedView.text}</div>}
              </div>
              {info ? (
                <div>
                  <div className="text-xs font-semibold uppercase text-muted">Picked element</div>
                  <div className="mb-1 truncate text-xs text-muted">&lt;{info.tag}&gt; {info.text && `“${info.text}”`}</div>
                  <ul className="space-y-1">
                    {info.candidates.map((c) => (
                      <li key={c.selector} className="flex items-center gap-2">
                        <code className="min-w-0 flex-1 truncate text-xs" title={c.selector}>{c.selector}</code>
                        <span className={`shrink-0 rounded px-1.5 text-[11px] ${c.unique ? 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300' : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200'}`}>
                          {c.unique ? 'unique' : `${c.count} matches`}
                        </span>
                        <button onClick={() => use(c.selector)} className="shrink-0 text-xs text-link underline">use</button>
                        <button onClick={() => setTyped(c.selector)} title="Copy into the selector box to edit it" className="shrink-0 text-xs text-muted underline">edit</button>
                      </li>
                    ))}
                  </ul>
                  <p className="mt-2 text-xs text-muted">Prefer data-testid, aria-label, id or name. Path selectors (html &gt; body &gt; …) break easily when the page changes.</p>
                </div>
              ) : (
                <p className="text-xs text-muted">Click an element on the page to list selectors for it, with how many elements each one matches.</p>
              )}
            </aside>
          </div>
        )}
      </div>
    </div>
  );
}
