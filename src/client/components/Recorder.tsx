import { useModal } from '../lib/modal';
import { useEffect, useRef, useState } from 'react';
import { plural } from '../lib/format';
import { api, ApiError } from '../lib/api';
import { useLiveFrame } from '../lib/liveFrame';
import { confirmDialog } from './Dialogs';
import type { Step } from '../../shared/steps';

interface Candidate { selector: string; strategy: string; count: number; unique: boolean }
interface ElementInfo { tag: string; text: string; selector: string; candidates: Candidate[] }
interface SessionState { id: string; url: string; mode: 'act' | 'mask' | 'inspect'; steps: Step[]; cursor: number; viewport: { name: string; width: number; height: number } }
type Mode = SessionState['mode'];

const LABEL: Partial<Record<Step['type'], string>> = {
  navigate: 'Navigate', click: 'Click', type: 'Enter text', press: 'Press key', scroll: 'Scroll',
  waitForReady: 'Wait for visual stability', mask: 'Mask', capture: 'Checkpoint',
  check: 'Check', wait: 'Wait', setCookie: 'Set cookie', setStorage: 'Set storage', assertUrl: 'Assert URL', useGroup: 'Use group',
};

function describe(step: Step): string {
  return step.disabled ? `${describeStep(step)} (disabled)` : describeStep(step);
}

function describeStep(step: Step): string {
  switch (step.type) {
    case 'navigate': return `${LABEL.navigate}: ${step.url}`;
    case 'click': return `${LABEL.click}: ${step.selector}`;
    case 'type': return `${LABEL.type}: ${step.selector} = "${step.text}"`;
    case 'press': return `${LABEL.press}: ${step.key}`;
    case 'scroll': return `${LABEL.scroll}: y=${step.y ?? 0}`;
    case 'mask': return `${LABEL.mask}: ${step.selectors.join(', ')}`;
    case 'capture': return `${LABEL.capture}: ${step.key}`;
    case 'useGroup': return `${LABEL.useGroup}: ${step.group}`;
    case 'assertUrl': return `${LABEL.assertUrl}: ${step.includes}`;
    case 'wait': return `${LABEL.wait}: ${step.ms} ms`;
    default: {
      const label = LABEL[step.type] ?? step.type;
      return 'selector' in step && step.selector ? `${label}: ${step.selector}` : label;
    }
  }
}

/** Interactive recorder: a live screenshot of a headless browser the user drives. Steps are added to the scenario only on "Add to scenario". */
interface SelectorCheck { index: number; type: string; field: string; selector: string; expect: 'one' | 'some'; count: number; visible: number; problem: string | null; group?: { name: string; position: number } }

export function Recorder({ projectId, environments, viewports, onAppend, onClose, debugSteps, runTo, onApply, defaultViewport }: {
  projectId: string; environments: string[]; viewports: string[];
  onAppend: (steps: Step[]) => void; onClose: () => void;
  /** When set, the panel opens in step-debugging mode with these steps loaded; nothing is added to the scenario. */
  debugSteps?: Step[];
  /** Debugging: after starting, run the steps before this index automatically, then stop. */
  runTo?: number;
  /** Debugging: called with the steps changed in the debugger (such as fixed selectors) when the user applies them to the builder. */
  onApply?: (changes: { index: number; step: Step }[]) => void;
  defaultViewport?: string;
}) {
  const [env, setEnv] = useState(environments[0] ?? '');
  const [viewport, setViewport] = useState(
    defaultViewport && viewports.includes(defaultViewport) ? defaultViewport : viewports.includes('desktop') ? 'desktop' : (viewports[0] ?? ''));
  /** The steps as loaded into the debug session, to tell which ones were changed here. */
  const initialSteps = useRef<string[] | null>(null);
  const [startPath, setStartPath] = useState('/');
  const [session, setSession] = useState<SessionState | null>(null);
  // Set while the session is being deleted, so the frame poller stops first (no request to a session that is gone).
  const [closing, setClosing] = useState(false);
  const frame = useLiveFrame(closing ? null : (session?.id ?? null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<ElementInfo | null>(null);
  const [typeText, setTypeText] = useState('');
  const [navText, setNavText] = useState('/');
  const [checkKey, setCheckKey] = useState('');
  const [results, setResults] = useState<Record<number, string>>({});
  /** Selector re-check findings per step index (from "Check selectors"). */
  const [selectorChecks, setSelectorChecks] = useState<Record<number, SelectorCheck[]> | null>(null);
  const [checkSummary, setCheckSummary] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ index: number; value: string } | null>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const wheelDelta = useRef(0);
  const wheelBusy = useRef(false);
  const sessionRef = useRef<string | null>(null);

  // Close the browser session if the panel unmounts without finishing.
  useEffect(() => () => {
    if (sessionRef.current) void api(`/api/recorder/sessions/${sessionRef.current}`, { method: 'DELETE' }).catch(() => undefined);
  }, []);

  const fail = (e: unknown) => setError(e instanceof ApiError ? (e.body?.message ?? e.message) : (e as Error).message);

  const start = async () => {
    setBusy(true); setError(null);
    try {
      const s = await api<SessionState>('/api/recorder/sessions', {
        body: { projectId, environment: env, viewport, startPath, ...(debugSteps ? { steps: debugSteps } : {}) },
      });
      sessionRef.current = s.id;
      initialSteps.current = s.steps.map((x) => JSON.stringify(x));
      setSession(s); setNavText(s.url);
      if (debugSteps && runTo && runTo > 0) {
        // "Run up to here": replay the earlier steps so the chosen step can be tried in context.
        for (;;) {
          const r = await runNext(false);
          if (!r.ok || r.done || r.cursor >= runTo) break;
        }
      }
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  /** Indices of steps that differ from what was loaded (edited selectors), plus steps added in the debugger. */
  const changedIdx = session && initialSteps.current
    ? session.steps.flatMap((st, i) => (JSON.stringify(st) !== initialSteps.current![i] ? [i] : []))
    : [];

  const applyChanges = async () => {
    if (!session || !onApply) return;
    onApply(changedIdx.map((index) => ({ index, step: session.steps[index] })));
    await cancel();
  };

  const closeDebugger = async () => {
    if (onApply && changedIdx.length > 0) {
      const apply = await confirmDialog({
        title: `Apply ${plural(changedIdx.length, 'change')} to the builder?`,
        message: 'Steps were changed in the debugger (for example a fixed selector). Apply them to the builder, or close and discard them.',
        confirmLabel: 'Apply to builder', cancelLabel: 'Discard',
      });
      if (apply) { await applyChanges(); return; }
    }
    await cancel();
  };

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await fn(); await refresh(); } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const refresh = async () => {
    if (!sessionRef.current) return;
    const s = await api<SessionState>(`/api/recorder/sessions/${sessionRef.current}`);
    setSession(s);
    frame.refreshNow();
  };

  const input = (body: Record<string, unknown>) => api<any>(`/api/recorder/sessions/${sessionRef.current}/input`, { body });

  const onFrameClick = (e: React.MouseEvent<HTMLImageElement>) => {
    const img = imgRef.current;
    if (!img || !session) return;
    const r = img.getBoundingClientRect();
    const scale = img.naturalWidth / r.width;
    const x = Math.round((e.clientX - r.left) * scale);
    const y = Math.round((e.clientY - r.top) * scale);
    void act(async () => {
      const res = await input({ type: 'click', x, y });
      setInfo(res.info ?? null);
    });
  };

  // Wheel events are coalesced: one request in flight at a time, deltas summed while waiting.
  const onWheel = (e: React.WheelEvent) => {
    wheelDelta.current += e.deltaY;
    if (wheelBusy.current) return;
    const send = () => {
      const d = wheelDelta.current;
      wheelDelta.current = 0;
      if (d === 0) { wheelBusy.current = false; return; }
      wheelBusy.current = true;
      input({ type: 'scroll', deltaY: Math.max(-5000, Math.min(5000, d)) })
        .then(() => refresh())
        .catch(fail)
        .finally(() => send());
    };
    send();
  };

  const finish = async () => {
    if (!session) return;
    const steps = session.steps;
    setClosing(true);
    releaseSession();
    onAppend(steps);
    onClose();
  };

  /** Deletes the browser session in the background: closing the browser can take a while, and the panel should not wait for it. */
  const releaseSession = () => {
    const id = sessionRef.current;
    sessionRef.current = null;
    if (id) void api(`/api/recorder/sessions/${id}`, { method: 'DELETE' }).catch(() => undefined);
  };

  const cancel = async () => {
    setClosing(true);
    releaseSession();
    onClose();
  };

  const setMode = (mode: Mode) => act(async () => { await input({ type: 'mode', mode }); setInfo(null); });

  /** Runs the next debug step. A failure stops the sequence and keeps the cursor on that step. */
  const runNext = async (skip: boolean) => {
    const r = await api<{ index: number; ok: boolean; detail: string; done: boolean; cursor: number; steps: Step[] }>(
      `/api/recorder/sessions/${sessionRef.current}/next`, { body: { skip } });
    // Uses the response's step count: right after start, the `session` in this closure is still null.
    if (r.index < r.steps.length) {
      setResults((p) => ({ ...p, [r.index]: r.ok ? (skip ? 'skipped' : `ok: ${r.detail}`) : `failed: ${r.detail}` }));
    }
    await refresh();
    return r;
  };

  const stepOnce = (skip = false) => {
    setBusy(true); setError(null);
    runNext(skip).catch(fail).finally(() => setBusy(false));
  };

  const runAll = () => {
    setBusy(true); setError(null);
    (async () => {
      for (;;) {
        const r = await runNext(false);
        if (!r.ok || r.done) break;
      }
    })().catch(fail).finally(() => setBusy(false));
  };

  /** Runs the remaining steps and reports, per selector, whether it matches nothing or more than one element. */
  const checkSelectors = () => {
    setBusy(true); setError(null); setCheckSummary(null);
    (async () => {
      const r = await api<{ results: SelectorCheck[]; stoppedAt: { index: number; detail: string } | null }>(
        `/api/recorder/sessions/${sessionRef.current}/check-selectors`, { body: {} });
      const byStep: Record<number, SelectorCheck[]> = {};
      for (const c of r.results) (byStep[c.index] ??= []).push(c);
      setSelectorChecks(byStep);
      if (r.stoppedAt) setResults((p) => ({ ...p, [r.stoppedAt!.index]: `failed: ${r.stoppedAt!.detail}` }));
      const bad = r.results.filter((c) => c.problem).length;
      setCheckSummary(`Checked ${r.results.length} selector${r.results.length === 1 ? '' : 's'}: ${bad === 0 ? 'all match as expected' : `${bad} need attention`}${r.stoppedAt ? `. Stopped at step ${r.stoppedAt.index + 1}, which failed` : ''}.`);
      await refresh();
    })().catch(fail).finally(() => setBusy(false));
  };

  const testStep = async (index: number) => {
    setBusy(true);
    try {
      const r = await api<{ ok: boolean; detail: string }>(`/api/recorder/sessions/${sessionRef.current}/test`, { body: { index } });
      setResults((p) => ({ ...p, [index]: r.ok ? `ok: ${r.detail}` : `failed: ${r.detail}` }));
      await refresh();
    } catch (e) { fail(e); } finally { setBusy(false); }
  };

  const removeStep = (index: number) => act(async () => {
    await api(`/api/recorder/sessions/${sessionRef.current}/steps/${index}`, { method: 'DELETE' });
    setResults({});
  });

  const saveSelector = () => {
    if (!editing) return;
    const { index, value } = editing;
    void act(async () => {
      await api(`/api/recorder/sessions/${sessionRef.current}/steps/${index}`, { method: 'PATCH', body: { selector: value } });
      setEditing(null);
    });
  };

  const addFromInspect = (selector: string) => act(async () => {
    await api(`/api/recorder/sessions/${sessionRef.current}/steps`, { body: { type: 'click', selector } });
  });

  if (!session) {
    return (
      <Shell title={debugSteps ? 'Debug steps' : 'Record a scenario'} onClose={cancel}>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="text-sm">Environment
            <select value={env} onChange={(e) => setEnv(e.target.value)} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900">
              {environments.map((n) => <option key={n}>{n}</option>)}
            </select>
          </label>
          <label className="text-sm">Viewport
            <select value={viewport} onChange={(e) => setViewport(e.target.value)} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900">
              {viewports.map((n) => <option key={n}>{n}</option>)}
            </select>
          </label>
          <label className="text-sm">Start path
            <input value={startPath} onChange={(e) => setStartPath(e.target.value)} className="mt-1 w-full rounded border border-slate-300 px-2 py-1.5 dark:border-slate-700 dark:bg-slate-900" />
          </label>
        </div>
        <p className="mt-3 text-sm text-muted">The browser stays on the environment's address; links to other sites are blocked.</p>
        {debugSteps && runTo !== undefined && runTo > 0 && (
          <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">Steps 1–{runTo} run automatically after the page opens, then the debugger stops at step {runTo + 1}.</p>
        )}
        {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
        <div className="mt-4 flex justify-end gap-2">
          <button onClick={cancel} className="rounded border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700">Cancel</button>
          <button disabled={busy || !env || !viewport} onClick={start} className="rounded bg-blue-600 px-3 py-1.5 text-sm text-white disabled:opacity-40">{busy ? 'Starting…' : debugSteps ? (runTo ? `Start and run to step ${runTo + 1}` : 'Start debugging') : 'Start recording'}</button>
        </div>
      </Shell>
    );
  }

  const modeBtn = (m: Mode, label: string) => (
    <button key={m} onClick={() => setMode(m)} disabled={busy}
      className={`rounded px-3 py-1.5 text-sm ${session.mode === m ? 'bg-blue-600 text-white' : 'border border-slate-300 dark:border-slate-700'}`}>{label}</button>
  );

  return (
    <Shell title={debugSteps ? 'Debug steps' : 'Record a scenario'} onClose={debugSteps ? closeDebugger : cancel} wide>
      {debugSteps && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded border border-blue-300 bg-blue-50 p-2 text-sm dark:bg-blue-950">
          <span className="mr-auto">
            {session.cursor >= session.steps.length
              ? 'All steps have run.'
              : `Next: step ${session.cursor + 1} of ${session.steps.length}`}
            <span className="ml-2 text-xs text-muted">Steps run on the live page. Nothing is added to the scenario.</span>
          </span>
          <button disabled={busy || session.cursor >= session.steps.length} onClick={() => stepOnce(false)} className="rounded bg-blue-600 px-3 py-1 text-white disabled:opacity-40">Run next step</button>
          <button disabled={busy || session.cursor >= session.steps.length} onClick={runAll} className="rounded border border-slate-300 px-3 py-1 disabled:opacity-40 dark:border-slate-700">Run to end</button>
          <button disabled={busy || session.cursor >= session.steps.length} onClick={() => stepOnce(true)} className="rounded border border-slate-300 px-3 py-1 disabled:opacity-40 dark:border-slate-700">Skip step</button>
          <button disabled={busy || session.cursor >= session.steps.length} onClick={checkSelectors}
            title="Run the remaining steps and report selectors that match nothing or more than one element"
            className="rounded border border-slate-300 px-3 py-1 disabled:opacity-40 dark:border-slate-700">Check selectors</button>
          {checkSummary && <span className="w-full text-xs">{checkSummary}</span>}
        </div>
      )}
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_340px]">
        <div>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            {modeBtn('act', 'Act')}{modeBtn('mask', 'Mask elements')}{modeBtn('inspect', 'Inspect selectors')}
            <span className="ml-auto truncate text-xs text-muted" title={session.url}>{session.url}</span>
          </div>
          <div className="overflow-auto rounded border border-slate-300 bg-slate-100 dark:border-slate-700 dark:bg-slate-950" style={{ maxHeight: '60vh' }}
            onWheel={onWheel}>
            {frame.lost ? (
              <p className="p-6 text-sm text-muted">The live view stopped. Close and start a new recording.</p>
            ) : frame.src ? (
              <img ref={imgRef} alt="Live page" onClick={onFrameClick} src={frame.src} draggable={false}
                className={`block w-full select-none ${session.mode === 'mask' ? 'cursor-cell' : 'cursor-crosshair'}`} />
            ) : (
              // Keeps the page's shape while the first frame loads, so the panel does not jump.
              <div className="flex w-full items-center justify-center text-sm text-muted"
                style={{ aspectRatio: `${session.viewport.width} / ${session.viewport.height}` }}>Loading live view…</div>
            )}
          </div>
          <p className="mt-1 text-xs text-muted">
            {session.mode === 'act' && 'Click to act and record. Scroll over the page to record scrolling.'}
            {session.mode === 'mask' && 'Click elements to mask them in every capture. Nothing is clicked.'}
            {session.mode === 'inspect' && 'Click an element to see its selector options. Nothing is clicked.'}
          </p>
          {session.mode === 'inspect' && info && (
            <div className="mt-2 rounded border border-slate-300 p-2 text-sm dark:border-slate-700">
              <div className="mb-1 text-xs text-muted">&lt;{info.tag}&gt; {info.text && `“${info.text}”`}</div>
              {info.candidates.map((c) => (
                <div key={c.selector} className="flex items-center gap-2 py-0.5">
                  <code className="min-w-0 flex-1 truncate text-xs">{c.selector}</code>
                  <span className={`rounded px-1.5 text-[12px] ${c.unique ? 'bg-green-100 text-green-800' : 'bg-amber-100 text-amber-800'}`}>
                    {c.unique ? 'unique' : `${c.count} matches`}
                  </span>
                  {c.unique && <button onClick={() => addFromInspect(c.selector)} disabled={busy} className="text-xs text-link underline">add click</button>}
                </div>
              ))}
            </div>
          )}
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); const t = typeText; setTypeText(''); void act(() => input({ type: 'text', text: t })); }}>
              <input value={typeText} onChange={(e) => setTypeText(e.target.value)} placeholder="Type into the focused field"
                className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-900" />
              <button disabled={busy || !typeText} className="rounded border border-slate-300 px-2 text-sm disabled:opacity-40 dark:border-slate-700">Type</button>
            </form>
            <div className="flex flex-wrap gap-2">
              {['Enter', 'Tab', 'Escape'].map((k) => (
                <button key={k} disabled={busy} onClick={() => act(() => input({ type: 'key', key: k }))} className="rounded border border-slate-300 px-2 py-1 text-sm dark:border-slate-700">{k}</button>
              ))}
            </div>
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void act(() => input({ type: 'navigate', url: navText })); }}>
              <input value={navText} onChange={(e) => setNavText(e.target.value)} className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-900" />
              <button disabled={busy} className="rounded border border-slate-300 px-2 text-sm dark:border-slate-700">Go</button>
            </form>
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); const k = checkKey; setCheckKey(''); void act(() => input({ type: 'checkpoint', key: k })); }}>
              <input value={checkKey} onChange={(e) => setCheckKey(e.target.value)} placeholder="Checkpoint key, e.g. product-list"
                className="min-w-0 flex-1 rounded border border-slate-300 px-2 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-900" />
              <button disabled={busy || !checkKey} className="rounded border border-slate-300 px-2 text-sm disabled:opacity-40 dark:border-slate-700">Add checkpoint</button>
            </form>
          </div>
        </div>

        <aside className="min-h-0">
          <h3 className="mb-1 text-sm font-semibold">{debugSteps ? 'Scenario steps' : 'Recorded steps'} ({session.steps.length})</h3>
          <ol className="max-h-[70vh] space-y-1 overflow-auto text-sm">
            {session.steps.length === 0 && <li className="text-muted">Nothing yet. Interact with the page on the left.</li>}
            {session.steps.map((step, i) => (
              <li key={i} className={`rounded border p-2 ${debugSteps && i === session.cursor ? 'border-blue-500 bg-blue-50 dark:bg-blue-950' : 'border-slate-200 dark:border-slate-800'}`}>
                <div className="flex items-start gap-2">
                  <span className="w-5 text-right text-xs text-muted">{i + 1}</span>
                  <span className="min-w-0 flex-1 break-words">{describe(step)}</span>
                  {debugSteps && changedIdx.includes(i) && <span title="Changed in the debugger" className="rounded bg-amber-100 px-1.5 text-[11px] text-amber-800 dark:bg-amber-950 dark:text-amber-200">changed</span>}
                  <button title="Test on the live page" disabled={busy} onClick={() => testStep(i)} className="text-xs text-link underline">test</button>
                  {!debugSteps && <button title="Remove" disabled={busy} onClick={() => removeStep(i)} className="text-xs text-red-600">×</button>}
                </div>
                {'selector' in step && editing?.index === i ? (
                  <div className="mt-1 flex gap-1">
                    <input value={editing.value} onChange={(e) => setEditing({ index: i, value: e.target.value })} className="min-w-0 flex-1 rounded border border-slate-300 px-1 text-xs dark:border-slate-700 dark:bg-slate-900" />
                    <button onClick={saveSelector} className="text-xs text-link">save</button>
                    <button onClick={() => setEditing(null)} className="text-xs text-muted">cancel</button>
                  </div>
                ) : 'selector' in step ? (
                  <button onClick={() => setEditing({ index: i, value: (step as { selector: string }).selector })} className="mt-1 text-xs text-muted underline">edit selector</button>
                ) : null}
                {results[i] && <div className={`mt-1 text-xs ${results[i].startsWith('ok') ? 'text-green-700' : 'text-red-600'}`}>{results[i]}</div>}
                {selectorChecks?.[i]?.map((c, k) => (
                  <div key={k} className={`mt-1 break-all text-xs ${c.problem ? 'text-amber-700 dark:text-amber-300' : 'text-green-700'}`}>
                    {c.group && <span className="text-muted">group "{c.group.name}" step {c.group.position}: </span>}<code>{c.selector}</code>: {c.problem ?? (c.count === 1 ? 'unique match' : `${c.count} matches`)}
                  </div>
                ))}
              </li>
            ))}
          </ol>
        </aside>
      </div>
      {error && <p className="mt-2 text-sm text-red-600">{error}</p>}
      <div className="mt-4 flex items-center justify-end gap-2">
        {debugSteps ? (
          <>
            <span className="mr-auto text-xs text-muted">
              {onApply ? 'Selector fixes made here can be applied to the builder. Nothing is saved until you save the builder.' : 'Debugging does not change the scenario. Edit steps in the builder, then save.'}
            </span>
            {onApply && changedIdx.length > 0 && (
              <button onClick={applyChanges} disabled={busy} className="rounded bg-blue-600 px-3 py-1.5 text-sm text-white disabled:opacity-40">Apply {plural(changedIdx.length, 'change')} to builder</button>
            )}
            <button onClick={closeDebugger} className={`rounded px-3 py-1.5 text-sm ${onApply && changedIdx.length > 0 ? 'border border-slate-300 dark:border-slate-700' : 'bg-blue-600 text-white'}`}>Close debugger</button>
          </>
        ) : (
          <>
            <span className="mr-auto text-xs text-muted">Steps are added to the scenario only when you choose Add to scenario.</span>
            <button onClick={cancel} className="rounded border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700">Discard</button>
            <button onClick={finish} disabled={session.steps.length === 0 || busy} className="rounded bg-blue-600 px-3 py-1.5 text-sm text-white disabled:opacity-40">Add {plural(session.steps.length, 'step')} to scenario</button>
          </>
        )}
      </div>
    </Shell>
  );
}

function Shell({ title, children, onClose, wide }: { title: string; children: React.ReactNode; onClose: () => void; wide?: boolean }) {
  const modalRef = useModal<HTMLDivElement>();
  return (
    <div ref={modalRef} tabIndex={-1} className="fixed inset-0 z-50 flex items-start justify-center overflow-auto bg-black/50 p-4 outline-none" role="dialog" aria-modal="true" aria-label={title}>
      <div className={`mt-8 w-full rounded-lg bg-white p-4 shadow-xl dark:bg-slate-900 ${wide ? 'max-w-6xl' : 'max-w-2xl'}`}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button onClick={onClose} className="text-sm text-muted">Close</button>
        </div>
        {children}
      </div>
    </div>
  );
}
