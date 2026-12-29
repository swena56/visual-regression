import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { useLiveFrame } from '../lib/liveFrame';
import { Button, Check, Dialog, Field, Input, Notice, Segmented, Select, Tag } from '../ui';
import type { Step } from '../../shared/steps';
import { rowNames, rowValues, type ScenarioTable } from '../../shared/table';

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

export const CHECK_TONE = { ok: 'text-ok', warn: 'text-warn', bad: 'text-bad' } as const;

/**
 * Picks a selector by clicking an element on the live page. The session is kept by the studio after
 * the picker closes, so the next pick is instant and selector fields can be checked against it.
 */
export function SelectorPicker({ projectId, environments, viewports, defaultViewport, live, onLive, prepSteps, startPath, initial, title, onPick, onClose, startGroup, table }: {
  projectId: string; environments: string[]; viewports: string[]; defaultViewport?: string;
  live: LiveSession | null; onLive: (s: LiveSession | null) => void;
  /** Steps before the one being edited; replaying them puts the page in the right state. */
  prepSteps: Step[];
  startPath: string; initial: string; title: string;
  /** The step group the scenario starts with. */
  startGroup?: string | null;
  /** The scenario's table: the page is opened for one of its rows. */
  table?: ScenarioTable | null;
  onPick: (selector: string) => void; onClose: () => void;
}) {
  const [row, setRow] = useState(table?.rows[0][0] ?? '');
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
        body: { projectId, environment: env, viewport, startPath: path, ...(replay && prepSteps.length ? { steps: prepSteps } : {}), ...(startGroup ? { startGroup } : {}), ...(table ? { row: rowValues(table, row) } : {}) },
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

  const use = (selector: string) => { onPick(selector); onClose(); };
  const typedView = typedCheck && typedCheck.selector === typed.trim() ? describeCheck(typedCheck) : null;

  const problem = error && <Notice tone="bad" className="mt-3">{error}</Notice>;
  if (!live) {
    return (
      <Dialog size="lg" label="Pick a selector" title={title} onClose={onClose} description="The page stays open while the scenario is open, so you can pick more selectors and have them checked against it."
        footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" disabled={!!busy || !env || !viewport} onClick={start}>{busy ?? 'Open live page'}</Button></>}>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Environment"><Select value={env} onChange={(e) => setEnv(e.target.value)}>{environments.map((n) => <option key={n}>{n}</option>)}</Select></Field>
          <Field label="Viewport"><Select value={viewport} onChange={(e) => setViewport(e.target.value)}>{viewports.map((n) => <option key={n}>{n}</option>)}</Select></Field>
          {table && <Field label="Row of the table"><Select value={row} onChange={(e) => setRow(e.target.value)}>{rowNames(table).map((n) => <option key={n}>{n}</option>)}</Select></Field>}
          <Field label="Start path"><Input value={path} onChange={(e) => setPath(e.target.value)} /></Field>
        </div>
        {prepSteps.length > 0 && <Check className="mt-4" checked={replay} onChange={(e) => setReplay(e.target.checked)}
          label={`Replay the ${prepSteps.length === 1 ? 'step' : `${prepSteps.length} steps`} before this one first`} hint="So the page is in the state this step sees: signed in, menu open, and so on." />}
        {problem}
      </Dialog>
    );
  }
  return (
    <Dialog wide label="Pick a selector" title={title} onClose={onClose}>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_22rem]">
        <div>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <Segmented label="What a click does" value={mode} onChange={(m) => void switchMode(m)} options={[{ id: 'inspect', label: 'Pick element' }, { id: 'act', label: 'Use the page' }]} />
            <form className="flex min-w-0 flex-1 gap-1" onSubmit={(e) => { e.preventDefault(); void go(); }}>
              <Input value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Address" className="flex-1" />
              <Button>Go</Button>
            </form>
          </div>
          <div className="relative max-h-[62vh] overflow-auto rounded-md border border-line bg-surface" onWheel={onWheel}>
            {frame.lost ? (
              <div className="p-6 text-muted">The live view stopped. <Button variant="link" onClick={stop}>Start a new session</Button></div>
            ) : frame.src ? (
              <div className="relative">
                <img ref={imgRef} alt="Live page" src={frame.src} draggable={false} onClick={onFrameClick} className={`block w-full select-none ${mode === 'inspect' ? 'cursor-crosshair' : 'cursor-pointer'}`} />
                {info && mode === 'inspect' && (
                  <div className="pointer-events-none absolute border-2 border-accent bg-accent/10"
                    style={{ left: info.box.x * scale, top: info.box.y * scale, width: info.box.width * scale, height: info.box.height * scale }} />
                )}
              </div>
            ) : (
              <div className="flex w-full items-center justify-center text-muted" style={{ aspectRatio: `${live.width} / ${live.height}` }}>Loading live view…</div>
            )}
          </div>
          <p className="mt-1 text-sm text-muted">
            {mode === 'inspect' ? 'Click an element to see selectors for it. Nothing is clicked on the page.' : 'Clicks go to the page, to open menus or move to another screen. Switch back to pick.'}
            {' '}Live page: {live.environment}, {live.viewport}. <button className="text-link hover:underline" onClick={stop}>Start a new session</button>
          </p>
          {busy && <p role="status" className="mt-1 text-muted">{busy}</p>}
          {replayNote && <Notice tone="warn" className="mt-2">{replayNote}</Notice>}
          {problem}
        </div>

        <aside className="space-y-5">
          <div>
            <form className="flex items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (typed.trim()) use(typed.trim()); }}>
              <Field label="Selector" className="flex-1"><Input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="Type or pick a selector" aria-label="Selector" className="mono" /></Field>
              <Button variant="primary" disabled={!typed.trim()}>Use</Button>
            </form>
            {typedView && <div className={`mt-1 text-sm ${CHECK_TONE[typedView.tone]}`}>{typedView.text}</div>}
          </div>
          {info ? (
            <div>
              <h3 className="font-semibold">Picked element</h3>
              <div className="mb-1 truncate text-sm text-muted">&lt;{info.tag}&gt; {info.text && `“${info.text}”`}</div>
              <ul>
                {info.candidates.map((c) => (
                  <li key={c.selector} className="flex items-center gap-1 py-0.5">
                    <code className="min-w-0 flex-1 truncate text-sm" title={c.selector}>{c.selector}</code>
                    <Tag tone={c.unique ? 'ok' : 'warn'}>{c.unique ? 'unique' : `${c.count} matches`}</Tag>
                    <Button size="sm" variant="link" onClick={() => use(c.selector)}>Use</Button>
                    <Button size="sm" variant="ghost" onClick={() => setTyped(c.selector)} title="Copy into the selector box to edit it">Edit</Button>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-sm text-muted">Prefer data-testid, aria-label, id or name. Path selectors (html &gt; body &gt; …) break easily when the page changes.</p>
            </div>
          ) : (
            <p className="text-sm text-muted">Click an element on the page to list selectors for it, with how many elements each one matches.</p>
          )}
        </aside>
      </div>
    </Dialog>
  );
}
