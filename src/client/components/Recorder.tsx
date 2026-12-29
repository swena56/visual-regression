import { useEffect, useRef, useState } from 'react';
import { plural } from '../lib/format';
import { api, ApiError } from '../lib/api';
import { useLiveFrame } from '../lib/liveFrame';
import { confirmDialog } from './Dialogs';
import { Button, Dialog, Field, IconButton, Input, Notice, Segmented, Select, Tag, cx } from '../ui';
import type { Step } from '../../shared/steps';
import { rowNames, rowValues, type ScenarioTable } from '../../shared/table';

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

export function Recorder({ projectId, environments, viewports, onAppend, onClose, debugSteps, runTo, onApply, defaultViewport, startGroup, table }: {
  projectId: string; environments: string[]; viewports: string[];
  onAppend: (steps: Step[]) => void; onClose: () => void;
  /** When set, the panel opens in step-debugging mode with these steps loaded; nothing is added to the scenario. */
  debugSteps?: Step[];
  /** Debugging: after starting, run the steps before this index automatically, then stop. */
  runTo?: number;
  /** Debugging: called with the steps changed in the debugger (such as fixed selectors) when the user applies them to the builder. */
  onApply?: (changes: { index: number; step: Step }[]) => void;
  defaultViewport?: string;
  /** The step group the scenario starts with; it runs before anything else. */
  startGroup?: string | null;
  /** The scenario's table: the page is opened for one of its rows. */
  table?: ScenarioTable | null;
}) {
  const [row, setRow] = useState(table?.rows[0][0] ?? '');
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
        body: { projectId, environment: env, viewport, startPath, ...(debugSteps ? { steps: debugSteps } : {}), ...(startGroup ? { startGroup } : {}), ...(table ? { row: rowValues(table, row) } : {}) },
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

  const problem = error && <Notice tone="bad" className="mt-3">{error}</Notice>;
  const title = debugSteps ? 'Debug steps' : 'Record a scenario';
  if (!session) {
    return (
      <Dialog size="lg" title={title} description="The browser stays on the environment's address; links to other sites are blocked." onClose={() => void cancel()} footer={(
        <>
          <Button onClick={cancel}>Cancel</Button>
          <Button variant="primary" disabled={busy || !env || !viewport} onClick={start}>{busy ? 'Starting…' : debugSteps ? (runTo ? `Start and run to step ${runTo + 1}` : 'Start debugging') : 'Start recording'}</Button>
        </>
      )}>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Environment"><Select value={env} onChange={(e) => setEnv(e.target.value)}>{environments.map((n) => <option key={n}>{n}</option>)}</Select></Field>
          <Field label="Viewport"><Select value={viewport} onChange={(e) => setViewport(e.target.value)}>{viewports.map((n) => <option key={n}>{n}</option>)}</Select></Field>
          {table && <Field label="Row of the table"><Select value={row} onChange={(e) => setRow(e.target.value)}>{rowNames(table).map((n) => <option key={n}>{n}</option>)}</Select></Field>}
          <Field label="Start path"><Input value={startPath} onChange={(e) => setStartPath(e.target.value)} /></Field>
        </div>
        {debugSteps && runTo !== undefined && runTo > 0 && <p className="mt-3 text-muted">Steps 1–{runTo} run automatically after the page opens, then the debugger stops at step {runTo + 1}.</p>}
        {problem}
      </Dialog>
    );
  }

  const allRun = session.cursor >= session.steps.length;
  const applies = !!onApply && changedIdx.length > 0;
  return (
    <Dialog wide title={title} onClose={() => void (debugSteps ? closeDebugger() : cancel())} footer={debugSteps ? (
      <>
        <span className="mr-auto text-sm text-muted">{onApply ? 'Selectors fixed here can be applied to the scenario. Nothing is saved until you save it.' : 'Debugging does not change the scenario.'}</span>
        <Button variant={applies ? 'secondary' : 'primary'} onClick={closeDebugger}>Close debugger</Button>
        {applies && <Button variant="primary" onClick={applyChanges} disabled={busy}>Apply {plural(changedIdx.length, 'change')}</Button>}
      </>
    ) : (
      <>
        <span className="mr-auto text-sm text-muted">Nothing is added to the scenario until you choose to.</span>
        <Button onClick={cancel}>Discard</Button>
        <Button variant="primary" onClick={finish} disabled={session.steps.length === 0 || busy}>Add {plural(session.steps.length, 'step')} to scenario</Button>
      </>
    )}>
      {debugSteps && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-surface p-2 pl-3">
          <span className="mr-auto font-medium">{allRun ? 'All steps have run' : `Next: step ${session.cursor + 1} of ${session.steps.length}`}</span>
          <Button size="sm" disabled={busy || allRun} onClick={() => stepOnce(false)}>Run next step</Button>
          <Button size="sm" variant="ghost" disabled={busy || allRun} onClick={runAll}>Run to end</Button>
          <Button size="sm" variant="ghost" disabled={busy || allRun} onClick={() => stepOnce(true)}>Skip step</Button>
          <Button size="sm" variant="ghost" disabled={busy || allRun} onClick={checkSelectors} title="Run the remaining steps and report selectors that match nothing or more than one element">Check selectors</Button>
          {checkSummary && <span role="status" className="w-full text-sm">{checkSummary}</span>}
        </div>
      )}
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_20rem]">
        <div>
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <Segmented label="What a click does" value={session.mode} onChange={(m) => void setMode(m)}
              options={([['act', 'Use the page'], ['mask', 'Mask elements'], ['inspect', 'Inspect selectors']] as const).map(([id, label]) => ({ id, label, disabled: busy }))} />
            <span className="ml-auto min-w-0 truncate text-sm text-muted" title={session.url}>{session.url}</span>
          </div>
          <div className="max-h-[60vh] overflow-auto rounded-md border border-line bg-surface" onWheel={onWheel}>
            {frame.lost ? (
              <p className="p-6 text-muted">The live view stopped. Close and start again.</p>
            ) : frame.src ? (
              <img ref={imgRef} alt="Live page" onClick={onFrameClick} src={frame.src} draggable={false}
                className={`block w-full select-none ${session.mode === 'mask' ? 'cursor-cell' : 'cursor-crosshair'}`} />
            ) : (
              // Keeps the page's shape while the first frame loads, so the panel does not jump.
              <div className="flex w-full items-center justify-center text-muted" style={{ aspectRatio: `${session.viewport.width} / ${session.viewport.height}` }}>Loading live view…</div>
            )}
          </div>
          <p className="mt-1 text-sm text-muted">
            {session.mode === 'act' && 'Click to act and record. Scroll over the page to record scrolling.'}
            {session.mode === 'mask' && 'Click elements to mask them in every capture. Nothing is clicked.'}
            {session.mode === 'inspect' && 'Click an element to see its selector options. Nothing is clicked.'}
          </p>
          {session.mode === 'inspect' && info && (
            <div className="mt-2 rounded-md bg-surface p-3">
              <div className="mb-1 text-sm text-muted">&lt;{info.tag}&gt; {info.text && `“${info.text}”`}</div>
              {info.candidates.map((c) => (
                <div key={c.selector} className="flex items-center gap-2 py-0.5">
                  <code className="min-w-0 flex-1 truncate text-sm" title={c.selector}>{c.selector}</code>
                  <Tag tone={c.unique ? 'ok' : 'warn'}>{c.unique ? 'unique' : `${c.count} matches`}</Tag>
                  {c.unique && <Button size="sm" variant="link" onClick={() => addFromInspect(c.selector)} disabled={busy}>Add click</Button>}
                </div>
              ))}
            </div>
          )}
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); const t = typeText; setTypeText(''); void act(() => input({ type: 'text', text: t })); }}>
              <Input value={typeText} onChange={(e) => setTypeText(e.target.value)} placeholder="Type into the focused field" aria-label="Text to type" className="flex-1" />
              <Button disabled={busy || !typeText}>Type</Button>
            </form>
            <div className="flex flex-wrap gap-1">
              {['Enter', 'Tab', 'Escape'].map((k) => <Button key={k} variant="ghost" disabled={busy} title={`Press ${k} on the page`} onClick={() => act(() => input({ type: 'key', key: k }))}>{k}</Button>)}
            </div>
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); void act(() => input({ type: 'navigate', url: navText })); }}>
              <Input value={navText} onChange={(e) => setNavText(e.target.value)} aria-label="Address to open" className="flex-1" />
              <Button disabled={busy}>Go</Button>
            </form>
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); const k = checkKey; setCheckKey(''); void act(() => input({ type: 'checkpoint', key: k })); }}>
              <Input value={checkKey} onChange={(e) => setCheckKey(e.target.value)} placeholder="Checkpoint, e.g. product-list" aria-label="Checkpoint key" className="flex-1" />
              <Button disabled={busy || !checkKey}>Add checkpoint</Button>
            </form>
          </div>
        </div>

        <aside className="min-h-0">
          <h3 className="mb-2 font-semibold">{debugSteps ? 'Scenario steps' : 'Recorded steps'} ({session.steps.length})</h3>
          <ol className="max-h-[70vh] space-y-0.5 overflow-auto">
            {session.steps.length === 0 && <li className="text-muted">Nothing yet. Use the page on the left.</li>}
            {session.steps.map((step, i) => (
              <li key={i} className={cx('rounded-md p-2', debugSteps && i === session.cursor && 'bg-selected')}>
                <div className="flex items-start gap-2">
                  <span className="tabular w-5 text-right text-sm text-muted">{i + 1}</span>
                  <span className="min-w-0 flex-1 break-words">{describe(step)}</span>
                  {debugSteps && changedIdx.includes(i) && <Tag tone="warn" title="Changed in the debugger">changed</Tag>}
                  <Button size="sm" variant="link" title="Test on the live page" disabled={busy} onClick={() => testStep(i)} className="-my-1">Test</Button>
                  {!debugSteps && <IconButton size="sm" icon="close" label={`Remove step ${i + 1}`} disabled={busy} onClick={() => removeStep(i)} className="-my-1" />}
                </div>
                {'selector' in step && editing?.index === i ? (
                  <div className="mt-1 flex gap-1">
                    <Input value={editing.value} onChange={(e) => setEditing({ index: i, value: e.target.value })} aria-label="Selector" className="mono h-7 flex-1" />
                    <Button size="sm" onClick={saveSelector}>Save</Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
                  </div>
                ) : 'selector' in step ? (
                  <Button size="sm" variant="link" onClick={() => setEditing({ index: i, value: (step as { selector: string }).selector })} className="ml-6">Edit selector</Button>
                ) : null}
                {results[i] && <div className={cx('mt-1 pl-7 text-sm', results[i].startsWith('failed') ? 'text-bad' : 'text-ok')}>{results[i]}</div>}
                {selectorChecks?.[i]?.map((c, k) => (
                  <div key={k} className={cx('mt-1 break-all pl-7 text-sm', c.problem ? 'text-warn' : 'text-ok')}>
                    {c.group && <span className="text-muted">group "{c.group.name}" step {c.group.position}: </span>}<code>{c.selector}</code>: {c.problem ?? (c.count === 1 ? 'unique match' : `${c.count} matches`)}
                  </div>
                ))}
              </li>
            ))}
          </ol>
        </aside>
      </div>
      {problem}
    </Dialog>
  );
}
