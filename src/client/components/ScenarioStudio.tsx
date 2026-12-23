import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { confirmDialog, promptDialog } from './Dialogs';
import { api, ApiError, thumbUrl } from '../lib/api';
import { setEnvNames } from '../lib/editorEnv';
import { usePersisted } from '../lib/prefs';
// Monaco is about 3 MB: load it only when a code view is opened, so the visual builder opens quickly.
const LazyCodeEditor = lazy(() => import('./CodeEditor').then((m) => ({ default: m.CodeEditor })));
const CodeEditor = (props: ComponentProps<typeof LazyCodeEditor>) => (
  <Suspense fallback={<p className="p-4 text-xs text-slate-500">Loading editor…</p>}><LazyCodeEditor {...props} /></Suspense>
);
import { Recorder } from './Recorder';
import { CHECK_TONE, SelectorPicker, checkSelector, describeCheck, type LiveSession, type SelectorCheck } from './SelectorPicker';
import { expandGroups, linkKeyCollisions, STEP_CATALOG, specProblems, supportsOptional, uniqueCheckpointKey, withUniqueCheckpointKeys, type Step, type StepType } from '../../shared/steps';

export interface ScenarioRef { id: string; name: string; script_path: string; tags: string[]; viewports: string[] }
export interface ProjectContext {
  projectId: string;
  stepGroups: Record<string, Step[]>;
  environments: Record<string, { baseUrl: string }>;
  viewports: Record<string, { width: number; height: number }>;
  authProfiles: Record<string, { loginUrl: string }>;
  env: Record<string, string>;
}

interface Spec { name: string; tags: string[]; viewports: string[]; steps: Step[] }
type Tab = 'builder' | 'code' | 'revisions';
interface Revision { revision: number; mode: string; sha256: string; actor: string; comment: string; created_at: string }
interface RefHead { id: string; key: string; viewport: string; current_revision: number; current_sha256: string | null }
interface ScriptResponse { scriptPath: string; content: string; mode: 'visual' | 'code'; reason?: string; spec?: Spec }

type FieldKind = 'text' | 'number' | 'textarea' | 'list' | 'bool' | 'profile' | 'choice' | 'group';
interface Field {
  key: string; label: string; kind: FieldKind; hint?: string; placeholder?: string;
  /** Empty input removes the value instead of storing an empty string. */
  optional?: boolean;
  /** A CSS selector (or a list of them): offers picking from the live page and checks matches. */
  selector?: boolean;
  /** Values for a 'choice' field: [value, label]. */
  options?: [string, string][];
}

const FIELDS: Partial<Record<StepType, Field[]>> = {
  navigate: [{ key: 'url', label: 'URL', kind: 'text', placeholder: '{{baseUrl}}/', hint: 'Path starting with / uses the environment base URL. {{env.NAME}} is allowed.' }],
  click: [{ key: 'selector', label: 'Selector', kind: 'text', selector: true, placeholder: '[data-testid="checkout"]', hint: 'Prefer data-testid, e.g. [data-testid="checkout"]' }],
  type: [
    { key: 'selector', label: 'Selector', kind: 'text', selector: true, placeholder: 'input[name="email"]' },
    { key: 'text', label: 'Text', kind: 'text', hint: 'Sets the field value. {{env.NAME}} resolves at run time.' },
  ],
  select: [{ key: 'selector', label: 'Select element', kind: 'text', selector: true, placeholder: 'select[name="size"]' }, { key: 'value', label: 'Option value', kind: 'text' }],
  hover: [{ key: 'selector', label: 'Selector', kind: 'text', selector: true }],
  press: [{ key: 'key', label: 'Key', kind: 'text', hint: 'e.g. Enter, Tab, Escape, ArrowDown' }],
  scroll: [
    { key: 'selector', label: 'Element (optional)', kind: 'text', selector: true, optional: true, hint: 'Leave empty to scroll the window to x/y' },
    { key: 'x', label: 'X', kind: 'number', placeholder: '0' }, { key: 'y', label: 'Y', kind: 'number', placeholder: '0' },
  ],
  waitForSelector: [{ key: 'selector', label: 'Selector', kind: 'text', selector: true }, { key: 'timeoutMs', label: 'Timeout (ms)', kind: 'number', placeholder: '15000' }],
  waitForState: [
    { key: 'expression', label: 'JavaScript expression (true when ready)', kind: 'textarea', hint: 'e.g. window.__appReady === true' },
    { key: 'timeoutMs', label: 'Timeout (ms)', kind: 'number', placeholder: '15000' },
  ],
  waitForReady: [{ key: 'waitFor', label: 'Required selectors (one per line)', kind: 'list', selector: true }],
  authenticate: [{ key: 'profile', label: 'Sign-in profile', kind: 'profile' }],
  mockResponse: [
    { key: 'urlIncludes', label: 'URL contains', kind: 'text' },
    { key: 'status', label: 'Status', kind: 'number', placeholder: '200' },
    { key: 'contentType', label: 'Content type', kind: 'text' },
    { key: 'body', label: 'Body', kind: 'textarea' },
  ],
  mask: [{ key: 'selectors', label: 'Selectors to mask (one per line)', kind: 'list', selector: true }],
  assertVisible: [{ key: 'selector', label: 'Selector', kind: 'text', selector: true }],
  assertText: [{ key: 'selector', label: 'Selector', kind: 'text', selector: true }, { key: 'text', label: 'Must contain', kind: 'text' }],
  capture: [
    { key: 'key', label: 'Checkpoint key', kind: 'text', hint: 'Stable identifier. Changing it creates new references.' },
    { key: 'fullPage', label: 'Full page', kind: 'bool' },
    { key: 'element', label: 'Element only (optional selector)', kind: 'text', selector: true, optional: true },
    { key: 'mask', label: 'Mask selectors (one per line)', kind: 'list', selector: true },
  ],
  customJs: [{ key: 'code', label: 'JavaScript (runs inside run())', kind: 'textarea', hint: 'Has page, capture, actions, baseUrl, env, viewport and log, as in a hand-written script.' }],
  check: [
    { key: 'selector', label: 'Checkbox or radio', kind: 'text', selector: true, placeholder: 'input[name="terms"]' },
    { key: 'checked', label: 'Ticked (untick to uncheck)', kind: 'bool', hint: 'Clicks only when the box is not already in this state.' },
  ],
  wait: [{ key: 'ms', label: 'Milliseconds', kind: 'number', placeholder: '500',
    hint: 'Prefer "Wait for element" or "Wait for application state": a fixed pause slows every run and can still be too short on a slow day.' }],
  setCookie: [
    { key: 'name', label: 'Name', kind: 'text' },
    { key: 'value', label: 'Value', kind: 'text', hint: 'Set for the environment address. {{env.NAME}} is allowed. Takes effect on the next page load.' },
  ],
  setStorage: [
    { key: 'storage', label: 'Storage', kind: 'choice', options: [['local', 'localStorage'], ['session', 'sessionStorage']] },
    { key: 'key', label: 'Key', kind: 'text' },
    { key: 'value', label: 'Value', kind: 'textarea', hint: 'Needs a page from the site to be open (navigate first). Navigate again if the app reads it only when it starts.' },
  ],
  assertUrl: [
    { key: 'includes', label: 'URL contains', kind: 'text', placeholder: '/checkout', hint: '{{baseUrl}} and {{env.NAME}} are allowed. Waits up to the timeout for the URL to change.' },
    { key: 'timeoutMs', label: 'Timeout (ms)', kind: 'number', placeholder: '5000' },
  ],
  useGroup: [{ key: 'group', label: 'Step group', kind: 'group', hint: 'Linked: when the group is saved again, scenarios that use it are rewritten with its new steps.' }],
};

/** Colour marker per palette group, so the step list can be scanned by kind. */
const GROUP_COLOR: Record<string, string> = {
  Navigation: 'bg-sky-500', Interaction: 'bg-violet-500', Waiting: 'bg-amber-500', Session: 'bg-emerald-500',
  Network: 'bg-cyan-500', Stability: 'bg-slate-400', Assertions: 'bg-rose-500', Capture: 'bg-blue-600', Advanced: 'bg-zinc-600', Groups: 'bg-teal-500',
};
const catalogFor = (type: StepType) => STEP_CATALOG.find((c) => c.type === type)!;

const SHORTCUTS = '↑↓ select · Shift/Ctrl+click or Shift+↑↓ select several · Alt+↑↓ move · Ctrl+D duplicate · Del delete · Ctrl+/ disable · Ctrl+Z undo · / add step · Enter edit';

const DEFAULT_SPEC = (name: string): Spec => ({ name, tags: [], viewports: ['desktop'], steps: [] });

// Client-only step ids keep list rows and the selection stable across reorders and undo. They are never sent to the server.
type Tagged = Step & { _id?: number };
let nextStepId = 1;
const tag = (s: Step): Step => {
  const copy = JSON.parse(JSON.stringify(s)) as Tagged;
  copy._id = nextStepId++;
  return copy;
};
const idOf = (s: Step) => (s as Tagged)._id as number;
const strip = (s: Step): Step => { const { _id: _ignored, ...rest } = s as Tagged; return rest as Step; };
const cleanSpec = (s: Spec): Spec => ({ ...s, steps: s.steps.map(strip) });

const isEditable = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || !!t.closest('input, textarea, select, .monaco-editor'));

interface History { past: Spec[]; future: Spec[]; lastKey: string | null; lastAt: number }
const HISTORY_LIMIT = 100;
/** Edits with the same key within this window (typing in one field) become one undo entry. */
const COALESCE_MS = 1500;

export function ScenarioStudio({ scenario, project, onClose, onChanged, onError }: {
  scenario: ScenarioRef; project: ProjectContext; onClose: () => void; onChanged: () => void; onError: (m: string) => void;
}) {
  const [loaded, setLoaded] = useState<ScriptResponse | null>(null);
  const [spec, setSpec] = useState<Spec | null>(null);
  const specRef = useRef<Spec | null>(null);
  /** The saved spec as JSON; the builder is dirty when the current spec differs from it. */
  const [saved, setSaved] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('builder');
  const openedRef = useRef(false);
  const [selIds, setSelIds] = useState<number[]>([]);
  const [focusId, setFocusId] = useState<number | null>(null);
  const anchorRef = useRef<number | null>(null);
  const [compiled, setCompiled] = useState('');
  const [issues, setIssues] = useState<string[]>([]);
  const [code, setCode] = useState('');
  const [codeDirty, setCodeDirty] = useState(false);
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [viewing, setViewing] = useState<{ revision: number; content: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const dragFrom = useRef<number | null>(null);
  const [recording, setRecording] = useState(false);
  const [debugging, setDebugging] = useState(false);
  const [stepGroups, setStepGroups] = useState<Record<string, Step[]>>(project.stepGroups);
  const [groupPick, setGroupPick] = useState('');
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState(0);
  const [codeOpen, setCodeOpen] = usePersisted<boolean>('vr.builder.codeOpen', true);
  const history = useRef<History>({ past: [], future: [], lastKey: null, lastAt: 0 });
  const [histSize, setHistSize] = useState({ undo: 0, redo: 0 });
  const listRef = useRef<HTMLOListElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const formRef = useRef<HTMLDivElement>(null);
  // Live page kept open for picking and checking selectors; closed with the studio.
  const [live, setLive] = useState<LiveSession | null>(null);
  const liveRef = useRef<LiveSession | null>(null);
  liveRef.current = live;
  const [picker, setPicker] = useState<{ id: number; key: string; list: boolean } | null>(null);
  /** Selector checks against the current live session, by selector text. */
  const [checks, setChecks] = useState<Record<string, SelectorCheck>>({});
  const [debugRunTo, setDebugRunTo] = useState<number | undefined>(undefined);
  const [refHeads, setRefHeads] = useState<RefHead[]>([]);
  /** Checkpoint key of each capture step as last saved, to warn when a key with references is renamed. */
  const savedKeys = useRef(new Map<number, string>());

  useEffect(() => {
    setEnvNames(Object.keys(project.env ?? {}));
  }, [project.env]);

  const replaceSpec = (next: Spec | null) => { specRef.current = next; setSpec(next); };
  const syncHistory = () => setHistSize({ undo: history.current.past.length, redo: history.current.future.length });
  const selectOnly = (id: number | null) => { setSelIds(id === null ? [] : [id]); setFocusId(id); anchorRef.current = id; };

  const load = useCallback(async () => {
    const r = await api<ScriptResponse>(`/api/scenarios/${scenario.id}/script`);
    // Hand-written scripts cannot be shown in the builder; open them straight in the code editor the first time.
    if (!openedRef.current) { openedRef.current = true; if (r.mode !== 'visual') setTab('code'); }
    setLoaded(r);
    setCode(r.content);
    setCodeDirty(false);
    const next = r.mode === 'visual' && r.spec ? { ...r.spec, steps: r.spec.steps.map(tag) } : null;
    specRef.current = next;
    setSpec(next);
    setSaved(next ? JSON.stringify(cleanSpec(next)) : null);
    savedKeys.current = new Map((next?.steps ?? []).flatMap((st) => (st.type === 'capture' ? [[idOf(st), st.key] as [number, string]] : [])));
    api<RefHead[]>(`/api/references?scenarioId=${scenario.id}`).then(setRefHeads).catch(() => setRefHeads([]));
    history.current = { past: [], future: [], lastKey: null, lastAt: 0 };
    setHistSize({ undo: 0, redo: 0 });
    setSelIds([]); setFocusId(null); anchorRef.current = null;
    setIssues([]);
    api<Revision[]>(`/api/scenarios/${scenario.id}/revisions`).then(setRevisions).catch(() => undefined);
  }, [scenario.id]);

  useEffect(() => { load().catch((e) => onError(e.message)); }, [load]);

  const readOnly = loaded?.mode === 'code' && spec === null;
  const dirty = useMemo(() => !!spec && JSON.stringify(cleanSpec(spec)) !== saved, [spec, saved]);
  const steps = spec?.steps ?? [];
  const selSet = useMemo(() => new Set(selIds), [selIds]);
  /** Indices of the selected steps, in list order. */
  const selectedIdx = useMemo(() => steps.flatMap((s, i) => (selSet.has(idOf(s)) ? [i] : [])), [steps, selSet]);
  const focusIdx = focusId === null ? -1 : steps.findIndex((s) => idOf(s) === focusId);

  // Validated in the browser with the same schema the server uses, so problems show as you type.
  const problems = useMemo(() => (spec ? specProblems(cleanSpec(spec), stepGroups) : null), [spec, stepGroups]);
  const problemCount = problems?.count ?? 0;

  // Live generated code for the builder. Only compiled when the spec is valid and the panel is open.
  useEffect(() => {
    if (!spec || !codeOpen) return;
    if (problemCount > 0) {
      setCompiled(`// Fix the ${problemCount === 1 ? 'problem' : `${problemCount} problems`} marked in the builder to see the generated code.`);
      return;
    }
    const t = setTimeout(() => {
      api<{ content: string }>(`/api/scenarios/${scenario.id}/steps/compile`, { body: { spec: cleanSpec(spec) } })
        .then((r) => setCompiled(r.content))
        .catch((e) => setCompiled(`// Could not generate code: ${(e as Error).message}`));
    }, 350);
    return () => clearTimeout(t);
  }, [spec, problemCount, codeOpen, scenario.id]);

  // ---------- Editing with undo history ----------

  /** Applies an edit and records an undo entry. Edits sharing `coalesce` in quick succession share one entry. */
  const update = (fn: (s: Spec) => Spec, coalesce?: string) => {
    const cur = specRef.current;
    if (!cur) return;
    const next = fn(cur);
    if (next === cur) return;
    const h = history.current;
    const now = Date.now();
    if (!(coalesce && h.lastKey === coalesce && now - h.lastAt < COALESCE_MS)) {
      h.past.push(cur);
      if (h.past.length > HISTORY_LIMIT) h.past.shift();
    }
    h.future = [];
    h.lastKey = coalesce ?? null;
    h.lastAt = now;
    // A message such as "Saved as revision 3" is out of date once the spec changes again.
    setNotice(null);
    replaceSpec(next);
    syncHistory();
  };

  const undo = () => {
    const h = history.current;
    const cur = specRef.current;
    if (!cur || h.past.length === 0) return;
    h.future.push(cur);
    replaceSpec(h.past.pop()!);
    h.lastKey = null;
    syncHistory();
  };

  const redo = () => {
    const h = history.current;
    const cur = specRef.current;
    if (!cur || h.future.length === 0) return;
    h.past.push(cur);
    replaceSpec(h.future.pop()!);
    h.lastKey = null;
    syncHistory();
  };

  /** Inserts steps after the last selected step (or at the end) and selects them. */
  const insert = (newSteps: Step[]) => {
    if (!spec || newSteps.length === 0) return;
    const at = selectedIdx.length ? selectedIdx[selectedIdx.length - 1] + 1 : steps.length;
    const tagged = newSteps.map(tag);
    update((s) => ({ ...s, steps: [...s.steps.slice(0, at), ...tagged, ...s.steps.slice(at)] }));
    setSelIds(tagged.map(idOf));
    setFocusId(idOf(tagged[0]));
    anchorRef.current = idOf(tagged[0]);
  };

  const addStep = (type: StepType) => {
    if (!spec) return;
    const copy = JSON.parse(JSON.stringify(catalogFor(type).defaults)) as Step;
    if (copy.type === 'capture') copy.key = uniqueCheckpointKey(copy.key, steps);
    insert([copy]);
  };

  /** Moves the given steps one place up or down, keeping their order. Does nothing at the list edge. */
  const moveBy = (dir: -1 | 1, idxs: number[] = selectedIdx) => {
    if (idxs.length === 0) return;
    if (dir < 0 && idxs[0] === 0) return;
    if (dir > 0 && idxs[idxs.length - 1] === steps.length - 1) return;
    update((s) => {
      const arr = [...s.steps];
      const order = dir < 0 ? idxs : [...idxs].reverse();
      for (const i of order) [arr[i], arr[i + dir]] = [arr[i + dir], arr[i]];
      return { ...s, steps: arr };
    });
  };

  const moveTo = (from: number, to: number) => {
    if (from === to || to < 0 || to >= steps.length) return;
    update((s) => {
      const arr = [...s.steps];
      const [item] = arr.splice(from, 1);
      arr.splice(to, 0, item);
      return { ...s, steps: arr };
    });
    selectOnly(idOf(steps[from]));
  };

  const duplicateSteps = (idxs: number[] = selectedIdx) => {
    if (idxs.length === 0) return;
    const pool = [...steps];
    const copies = idxs.map((i) => {
      const copy = tag(steps[i]);
      // Checkpoint keys must stay unique, also among the copies themselves.
      if (copy.type === 'capture') copy.key = uniqueCheckpointKey(copy.key, pool);
      pool.push(copy);
      return copy;
    });
    const at = idxs[idxs.length - 1] + 1;
    update((s) => ({ ...s, steps: [...s.steps.slice(0, at), ...copies, ...s.steps.slice(at)] }));
    setSelIds(copies.map(idOf));
    setFocusId(idOf(copies[0]));
    anchorRef.current = idOf(copies[0]);
  };

  const removeSteps = (idxs: number[] = selectedIdx) => {
    if (idxs.length === 0) return;
    const gone = new Set(idxs);
    const remaining = steps.filter((_, i) => !gone.has(i));
    update((s) => ({ ...s, steps: s.steps.filter((_, i) => !gone.has(i)) }));
    const next = remaining[Math.min(idxs[0], remaining.length - 1)];
    selectOnly(next ? idOf(next) : null);
  };

  /** Disables the given steps, or enables them all if they are all disabled already. */
  const toggleDisabled = (idxs: number[] = selectedIdx) => {
    if (idxs.length === 0) return;
    const disable = idxs.some((i) => !steps[i].disabled);
    const set = new Set(idxs);
    update((s) => ({ ...s, steps: s.steps.map((st, i) => (set.has(i) ? ({ ...st, disabled: disable || undefined } as Step) : st)) }));
  };

  const setField = (id: number, key: string, value: unknown) => {
    update((s) => ({
      ...s,
      steps: s.steps.map((st) => (idOf(st) === id ? ({ ...st, [key]: value } as Step) : st)),
    }), `field:${id}:${key}`);
  };

  const clickRow = (e: React.MouseEvent, i: number) => {
    const id = idOf(steps[i]);
    const anchorIdx = anchorRef.current === null ? -1 : steps.findIndex((s) => idOf(s) === anchorRef.current);
    if (e.shiftKey && anchorIdx >= 0) {
      const [a, b] = anchorIdx < i ? [anchorIdx, i] : [i, anchorIdx];
      setSelIds(steps.slice(a, b + 1).map(idOf));
      setFocusId(id);
    } else if (e.ctrlKey || e.metaKey) {
      setSelIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
      setFocusId(id);
      anchorRef.current = id;
    } else {
      selectOnly(id);
    }
  };

  const onListKey = (e: React.KeyboardEvent) => {
    if (isEditable(e.target)) return;
    const mod = e.ctrlKey || e.metaKey;
    const k = e.key;
    if ((k === 'ArrowDown' || k === 'ArrowUp') && !mod) {
      e.preventDefault();
      const dir = k === 'ArrowDown' ? 1 : -1;
      if (e.altKey) { moveBy(dir); return; }
      if (steps.length === 0) return;
      const to = Math.max(0, Math.min(steps.length - 1, focusIdx < 0 ? (dir > 0 ? 0 : steps.length - 1) : focusIdx + dir));
      const id = idOf(steps[to]);
      const anchorIdx = anchorRef.current === null ? -1 : steps.findIndex((s) => idOf(s) === anchorRef.current);
      if (e.shiftKey && anchorIdx >= 0) {
        const [a, b] = anchorIdx < to ? [anchorIdx, to] : [to, anchorIdx];
        setSelIds(steps.slice(a, b + 1).map(idOf));
        setFocusId(id);
      } else {
        selectOnly(id);
      }
    } else if (k === 'Delete' || k === 'Backspace') {
      e.preventDefault(); removeSteps();
    } else if (mod && k.toLowerCase() === 'd') {
      e.preventDefault(); duplicateSteps();
    } else if (mod && k === '/') {
      e.preventDefault(); toggleDisabled();
    } else if (mod && k.toLowerCase() === 'a') {
      e.preventDefault(); setSelIds(steps.map(idOf));
    } else if (k === 'Escape' && selIds.length) {
      e.preventDefault(); selectOnly(null);
    } else if (k === 'Enter' && focusIdx >= 0) {
      e.preventDefault();
      formRef.current?.querySelector<HTMLElement>('input:not([type=checkbox]), textarea, select')?.focus();
    }
  };

  // ---------- Live page: picking and checking selectors ----------

  // Close the live session with the studio.
  useEffect(() => () => {
    if (liveRef.current) void api(`/api/recorder/sessions/${liveRef.current.id}`, { method: 'DELETE' }).catch(() => undefined);
  }, []);

  // Checks belong to one session (one page state); start fresh when it changes.
  useEffect(() => { setChecks({}); }, [live?.id]);

  const runChecks = useCallback((selectors: string[]) => {
    const session = liveRef.current;
    if (!session) return;
    for (const sel of new Set(selectors.map((x) => x.trim()).filter(Boolean))) {
      checkSelector(session.id, sel)
        .then((c) => { if (liveRef.current?.id === session.id) setChecks((cur) => ({ ...cur, [sel]: c })); })
        .catch((e) => { if (e instanceof ApiError && e.status === 404) setLive(null); });
    }
  }, []);

  const selectorValues = (st: Step): string[] => (FIELDS[st.type] ?? []).filter((f) => f.selector).flatMap((f) => {
    const v = (st as unknown as Record<string, unknown>)[f.key];
    return Array.isArray(v) ? (v as string[]) : typeof v === 'string' ? [v] : [];
  });

  // Selecting a step checks its selectors on the live page.
  const focusedStep = focusIdx >= 0 ? steps[focusIdx] : null;
  useEffect(() => {
    if (live && focusedStep) runChecks(selectorValues(focusedStep));
    // Only when the selection or session changes; edits are checked when a field loses focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live?.id, focusId]);

  const openPicker = (key: string, list: boolean) => {
    if (focusedStep) setPicker({ id: idOf(focusedStep), key, list });
  };

  const onPicked = (selector: string) => {
    if (!picker) return;
    const st = steps.find((x) => idOf(x) === picker.id);
    if (!st) return;
    if (picker.list) {
      const cur = ((st as unknown as Record<string, unknown>)[picker.key] as string[] | undefined) ?? [];
      if (!cur.includes(selector)) setField(picker.id, picker.key, [...cur, selector]);
    } else {
      setField(picker.id, picker.key, selector);
    }
    runChecks([selector]);
  };

  /** Applies selector fixes made in the debugger, as one undoable edit. */
  const applyDebugChanges = (changes: { index: number; step: Step }[]) => {
    if (changes.length === 0) return;
    update((s) => {
      const next = [...s.steps];
      for (const { index, step } of changes) {
        if (index < next.length) next[index] = { ...step, _id: idOf(next[index]) } as Tagged;
        else next.push(tag(step));
      }
      return { ...s, steps: next };
    });
    setNotice(`Applied ${changes.length} change(s) from the debugger. Save a revision to keep them.`);
  };

  const pickerStep = picker ? steps.findIndex((x) => idOf(x) === picker.id) : -1;
  /** Path of the last navigate step before a step, as a start path when not replaying. */
  const startPathBefore = (index: number) => {
    for (let i = index - 1; i >= 0; i--) {
      const st = steps[i];
      if (st.type === 'navigate' && !st.disabled) return st.url.replace(/^\{\{baseUrl\}\}/, '').startsWith('/') ? st.url.replace(/^\{\{baseUrl\}\}/, '') : '/';
    }
    return '/';
  };

  // Keep the focused step in view when it changes by keyboard.
  useEffect(() => {
    if (focusId === null) return;
    listRef.current?.querySelector(`[data-step-id="${focusId}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [focusId]);

  const canSaveBuilder = !readOnly && dirty && problemCount === 0;

  const saveBuilder = async () => {
    if (!spec || !canSaveBuilder) return;
    try {
      const r = await api<{ revision: number }>(`/api/scenarios/${scenario.id}/steps`, { method: 'PUT', body: { spec: cleanSpec(spec), comment: '' } });
      setNotice(`Saved as revision ${r.revision}`);
      setIssues([]);
      onChanged();
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.status === 400 && Array.isArray(e.body?.issues)) {
        setIssues(e.body.issues.map((x: { path: (string | number)[]; message: string }) => `${x.path.join('.')}: ${x.message}`));
      } else {
        onError((e as Error).message);
      }
    }
  };

  // Builder-wide keys: Ctrl+S saves, Ctrl+Z / Ctrl+Y undo and redo (text fields keep their own undo),
  // "/" jumps to step search. The Code tab's editor handles its own Ctrl+S.
  const keysRef = useRef({ save: saveBuilder, undo, redo });
  keysRef.current = { save: saveBuilder, undo, redo };
  useEffect(() => {
    if (tab !== 'builder' || readOnly || recording || debugging || picker) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && k === 's') { e.preventDefault(); void keysRef.current.save(); return; }
      if (isEditable(e.target)) return;
      if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) keysRef.current.redo(); else keysRef.current.undo(); }
      else if (mod && k === 'y') { e.preventDefault(); keysRef.current.redo(); }
      else if (!mod && !e.altKey && e.key === '/') { e.preventDefault(); searchRef.current?.focus(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tab, readOnly, recording, debugging, picker]);

  const saveCode = async () => {
    try {
      const r = await api<{ revision: number; mode: string }>(`/api/scenarios/${scenario.id}/script`, { method: 'PUT', body: { content: code, comment: '' } });
      setNotice(`Saved as revision ${r.revision} (${r.mode === 'visual' ? 'visual' : 'custom code'})`);
      onChanged();
      await load();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  const restore = async (rev: number) => {
    if (!(await confirmDialog({ title: `Restore revision ${rev}?`, message: 'It becomes a new revision; the current version stays in history.', confirmLabel: 'Restore' }))) return;
    try {
      await api(`/api/scenarios/${scenario.id}/revisions/${rev}/restore`, { body: {} });
      setNotice(`Restored revision ${rev}`);
      onChanged();
      await load();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  const view = async (rev: number) => {
    const r = await api<{ revision: number; content: string }>(`/api/scenarios/${scenario.id}/revisions/${rev}`);
    setViewing(r);
  };

  const close = async () => {
    if ((dirty || codeDirty) && !(await confirmDialog({ title: 'Discard unsaved changes?', message: 'Edits since the last saved revision will be lost.', confirmLabel: 'Discard', danger: true }))) return;
    onClose();
  };

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty || codeDirty) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, codeDirty]);

  /** Replaces a linked group step with copies of the group's steps. */
  const unlinkGroup = (id: number) => {
    const i = steps.findIndex((x) => idOf(x) === id);
    const st = steps[i];
    if (!st || st.type !== 'useGroup' || !stepGroups[st.group]) return;
    const copies = stepGroups[st.group].map(tag);
    update((s) => ({ ...s, steps: [...s.steps.slice(0, i), ...copies, ...s.steps.slice(i + 1)] }));
    setSelIds(copies.map(idOf)); setFocusId(idOf(copies[0])); anchorRef.current = idOf(copies[0]);
    setNotice(`Unlinked group "${st.group}": its steps are now part of this scenario.`);
  };

  /** Keeps a custom-code script in the builder as one custom JavaScript step (unsaved until Save). */
  const keepCodeAsStep = async () => {
    try {
      const r = await api<{ spec: Spec }>(`/api/scenarios/${scenario.id}/steps/from-code`, { body: {} });
      const next = { ...r.spec, steps: r.spec.steps.map(tag) };
      replaceSpec(next);
      selectOnly(idOf(next.steps[0]));
      setNotice('The code is now one Custom JavaScript step. Save a revision to switch the scenario back to the builder.');
    } catch (e) {
      onError(e instanceof ApiError ? (e.body?.message ?? e.message) : String(e));
    }
  };

  const saveGroup = async (idxs: number[]) => {
    const subset = idxs.length > 1;
    const name = (await promptDialog({
      title: subset ? `Save ${idxs.length} selected steps as a group` : 'Save steps as a group',
      message: 'Scenarios can link to the group (and follow later changes) or insert a copy. Saving over an existing group updates every scenario that links to it.',
      label: 'Group name', placeholder: 'sign in and open cart', confirmLabel: 'Save group', required: true,
    }))?.trim();
    if (!name) return;
    // Groups do not nest: linked groups among the steps are saved as their current steps.
    const chosen = (subset ? idxs.map((i) => steps[i]) : steps).map(strip);
    const groupSteps = expandGroups(chosen, stepGroups).steps.map((e) => e.step);
    if (stepGroups[name] && !(await confirmDialog({ title: `Replace group "${name}"?`, message: 'Scenarios that link to it are rewritten with the new steps, each as a new script revision.', confirmLabel: 'Replace group' }))) return;
    try {
      const r = await api<{ updated?: string[]; failed?: { scenario: string; message: string }[] }>(`/api/projects/${project.projectId}/step-groups`, { body: { name, steps: groupSteps } });
      setStepGroups((g) => ({ ...g, [name]: groupSteps }));
      const updated = r.updated ?? [];
      const failed = r.failed ?? [];
      setNotice(`Saved group "${name}".${updated.length ? ` Updated ${updated.length} linked scenario(s): ${updated.join(', ')}.` : ''}`);
      if (failed.length) onError(`Group "${name}" saved, but these linked scenarios could not be updated: ${failed.map((f) => `${f.scenario} (${f.message})`).join('; ')}`);
      // This scenario may have been one of them; reload it if there is nothing unsaved to lose.
      if (updated.includes(spec?.name ?? '') && !dirty) await load();
    } catch (e) {
      onError(e instanceof ApiError ? (e.body?.message ?? e.message) : String(e));
    }
  };

  const profileNames = useMemo(() => Object.keys(project.authProfiles ?? {}), [project.authProfiles]);
  const current = focusIdx >= 0 && selectedIdx.length <= 1 ? steps[focusIdx] : null;
  const groups = useMemo(() => Array.from(new Set(STEP_CATALOG.map((c) => c.group))), []);
  const q = query.trim().toLowerCase();
  const matches = useMemo(
    () => (q ? STEP_CATALOG.filter((c) => `${c.label} ${c.type} ${c.group}`.toLowerCase().includes(q)) : []),
    [q],
  );
  const firstBadStep = useMemo(() => {
    const idx = Object.keys(problems?.steps ?? {}).map(Number);
    return idx.length ? Math.min(...idx) : null;
  }, [problems]);
  const generalProblem = (field: string) => problems?.general.filter((g) => g.field === field || g.field.startsWith(`${field}.`)).map((g) => g.message) ?? [];
  const otherGeneral = problems?.general.filter((g) => !['name', 'tags', 'viewports'].some((f) => g.field === f || g.field.startsWith(`${f}.`))) ?? [];
  const btn = 'rounded border border-slate-300 px-2 py-1 disabled:opacity-40 dark:border-slate-700';

  const addFromSearch = (type: StepType) => {
    addStep(type);
    setQuery('');
    setHighlight(0);
    listRef.current?.focus();
  };

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4">
      {debugging && spec && (
        <Recorder projectId={project.projectId} environments={Object.keys(project.environments)} viewports={Object.keys(project.viewports)}
          debugSteps={steps.map(strip)}
          runTo={debugRunTo}
          defaultViewport={spec.viewports[0]}
          onApply={applyDebugChanges}
          onClose={() => { setDebugging(false); setDebugRunTo(undefined); }}
          onAppend={() => undefined} />
      )}
      {picker && pickerStep >= 0 && (
        <SelectorPicker projectId={project.projectId} environments={Object.keys(project.environments)} viewports={Object.keys(project.viewports)}
          defaultViewport={spec?.viewports[0]}
          live={live} onLive={setLive}
          prepSteps={steps.slice(0, pickerStep).map(strip)}
          startPath={startPathBefore(pickerStep)}
          initial={picker.list ? '' : String((steps[pickerStep] as unknown as Record<string, unknown>)[picker.key] ?? '')}
          title={`Pick a selector for step ${pickerStep + 1}: ${catalogFor(steps[pickerStep].type).label}`}
          onPick={onPicked}
          onClose={() => setPicker(null)} />
      )}
      {recording && (
        <Recorder projectId={project.projectId} environments={Object.keys(project.environments)} viewports={Object.keys(project.viewports)}
          onClose={() => setRecording(false)}
          onAppend={(recorded) => { update((sp) => ({ ...sp, steps: [...sp.steps, ...recorded.map(tag)] })); setNotice(`Added ${recorded.length} recorded step(s). Save a revision to keep them.`); }} />
      )}
      <div className="flex h-full max-h-[94vh] w-full max-w-7xl flex-col rounded-lg bg-white shadow-xl dark:bg-slate-900">
        <header className="flex items-center justify-between border-b border-slate-200 px-4 py-2 dark:border-slate-800">
          <div>
            <div className="font-semibold">{scenario.name}</div>
            <div className="mono text-xs text-slate-500">
              {scenario.script_path} · {loaded?.mode === 'visual' ? 'visual builder' : 'custom code'}
              {(dirty || codeDirty) && ' · unsaved changes'}
              {notice && ` · ${notice}`}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <nav className="flex overflow-hidden rounded border border-slate-300 text-xs dark:border-slate-700">
              {(['builder', 'code', 'revisions'] as Tab[]).map((t) => (
                <button key={t} onClick={() => setTab(t)} className={`px-3 py-1.5 capitalize ${tab === t ? 'bg-blue-600 text-white' : ''}`}>{t === 'builder' ? 'Visual builder' : t}</button>
              ))}
            </nav>
            <button onClick={close} className="rounded border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700">Close</button>
          </div>
        </header>

        {tab === 'builder' && readOnly && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
              <b>Custom code:</b> this script was {loaded?.reason === 'edited-after-generation' ? 'edited by hand after the builder generated it' : 'written by hand'}, so the visual builder cannot represent it.
            </div>
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm text-slate-600 dark:text-slate-300">
              <p>Edit this scenario in the Code tab.</p>
              <div className="flex gap-2">
                <button onClick={() => setTab('code')} className="rounded bg-blue-600 px-3 py-1.5 text-white">Open the Code tab</button>
                <button onClick={keepCodeAsStep} title="The body of run() becomes one Custom JavaScript step you can add builder steps around" className="rounded border border-slate-300 px-3 py-1.5 dark:border-slate-700">Keep the code as one builder step</button>
                <button onClick={() => replaceSpec(DEFAULT_SPEC(scenario.name))} className="rounded border border-slate-300 px-3 py-1.5 dark:border-slate-700">Start over in the builder</button>
              </div>
              <p className="max-w-xl text-xs text-slate-500">Keeping the code puts the body of <code>run()</code> into one Custom JavaScript step, so you can add builder steps before or after it. Starting over begins with no steps. Either way, nothing changes until you save, and the current code stays in revision history.</p>
            </div>
          </div>
        )}

        {tab === 'builder' && !readOnly && (
          <div className="flex min-h-0 flex-1 flex-col">
            {issues.length > 0 && (
              <div className="border-b border-red-300 bg-red-50 px-4 py-2 text-xs text-red-800 dark:bg-red-950 dark:text-red-200">
                {issues.map((m, k) => <div key={k}>{m}</div>)}
              </div>
            )}
            <div className="flex items-center gap-2 border-b border-slate-200 px-4 py-1.5 text-xs dark:border-slate-800">
              <button disabled={histSize.undo === 0} onClick={undo} title="Undo (Ctrl+Z)" className={btn}>↶ Undo</button>
              <button disabled={histSize.redo === 0} onClick={redo} title="Redo (Ctrl+Y or Ctrl+Shift+Z)" className={btn}>↷ Redo</button>
              <span className="ml-2 hidden text-slate-500 lg:inline">Need a step you can't type? Record it on the live page.</span>
              {live ? (
                <span className="ml-auto flex items-center gap-1 rounded border border-green-300 bg-green-50 px-2 py-1 text-green-800 dark:border-green-800 dark:bg-green-950 dark:text-green-300"
                  title="Selectors in the step settings are checked against this page">
                  <span className="h-1.5 w-1.5 rounded-full bg-green-500" />Live page: {live.environment} · {live.viewport}
                  <button className="ml-1 underline" onClick={() => { const id = live.id; setLive(null); void api(`/api/recorder/sessions/${id}`, { method: 'DELETE' }).catch(() => undefined); }}>disconnect</button>
                </span>
              ) : <span className="ml-auto" />}
              <button onClick={() => setRecording(true)} className={btn}>Record on live page…</button>
              <button disabled={steps.length === 0} onClick={() => { setDebugRunTo(undefined); setDebugging(true); }} title="Run the steps one at a time on the live page" className={btn}>Debug steps…</button>
              <select value={groupPick} disabled={Object.keys(stepGroups).length === 0}
                title="Inserted after the selected step, or at the end"
                onChange={(e) => {
                  const [how, ...rest] = e.target.value.split(':');
                  const name = rest.join(':');
                  setGroupPick('');
                  if (!name || !stepGroups[name]) return;
                  if (how === 'link') {
                    const clash = linkKeyCollisions(stepGroups[name], steps, stepGroups);
                    insert([{ type: 'useGroup', group: name }]);
                    setNotice(clash.length
                      ? `Linked group "${name}". Its checkpoint ${clash.length === 1 ? 'key' : 'keys'} ${clash.map((k) => `"${k}"`).join(', ')} ${clash.length === 1 ? 'is' : 'are'} already used in this scenario: rename the scenario's ${clash.length === 1 ? 'step' : 'steps'} or insert a copy instead, or saving will fail.`
                      : `Linked group "${name}".`);
                  } else {
                    const { steps: copy, renamed } = withUniqueCheckpointKeys(stepGroups[name], steps, stepGroups);
                    insert(copy);
                    setNotice(`Inserted a copy of group "${name}".${renamed.length ? ` Renamed checkpoint ${renamed.map(([a, b]) => `"${a}" to "${b}"`).join(', ')} because the scenario already uses ${renamed.length === 1 ? 'that key' : 'those keys'}.` : ''}`);
                  }
                }}
                className="rounded border border-slate-300 bg-transparent px-1 py-1 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900">
                <option value="">Insert group…</option>
                <optgroup label="Link (follows later changes to the group)">
                  {Object.keys(stepGroups).map((g) => <option key={`l${g}`} value={`link:${g}`}>{g}</option>)}
                </optgroup>
                <optgroup label="Insert a copy (edit freely)">
                  {Object.keys(stepGroups).map((g) => <option key={`c${g}`} value={`copy:${g}`}>{g} (copy)</option>)}
                </optgroup>
              </select>
              <button disabled={steps.length === 0} onClick={() => saveGroup(selectedIdx)} className={btn}>
                {selectedIdx.length > 1 ? `Save ${selectedIdx.length} selected as group…` : 'Save steps as group…'}
              </button>
            </div>
            <div className="flex min-h-0 flex-1">
              <aside className="flex w-52 shrink-0 flex-col border-r border-slate-200 text-xs dark:border-slate-800">
                <div className="border-b border-slate-200 p-2 dark:border-slate-800">
                  <input ref={searchRef} value={query} placeholder="Add step…  ( / )"
                    onChange={(e) => { setQuery(e.target.value); setHighlight(0); }}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowDown') { e.preventDefault(); setHighlight((h) => Math.min(h + 1, Math.max(matches.length - 1, 0))); }
                      else if (e.key === 'ArrowUp') { e.preventDefault(); setHighlight((h) => Math.max(h - 1, 0)); }
                      else if (e.key === 'Enter' && matches[highlight]) { e.preventDefault(); addFromSearch(matches[highlight].type); }
                      else if (e.key === 'Escape') { e.preventDefault(); setQuery(''); listRef.current?.focus(); }
                    }}
                    className="w-full rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
                </div>
                <div className="min-h-0 flex-1 overflow-auto p-2">
                  {q ? (
                    <>
                      {matches.map((c, k) => (
                        <button key={c.type} onClick={() => addFromSearch(c.type)} onMouseEnter={() => setHighlight(k)}
                          className={`mb-0.5 flex w-full items-center gap-2 rounded px-2 py-1 text-left ${k === highlight ? 'bg-blue-100 dark:bg-slate-700' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}>
                          <span className={`h-2 w-2 shrink-0 rounded-full ${GROUP_COLOR[c.group] ?? 'bg-slate-400'}`} />
                          <span className="flex-1">{c.label}</span>
                          <span className="text-[11px] text-slate-400">{c.group}</span>
                        </button>
                      ))}
                      {matches.length === 0 && <p className="px-2 text-slate-500">No step matches “{query}”.</p>}
                    </>
                  ) : groups.map((g) => (
                    <div key={g} className="mb-2">
                      <div className="mb-1 flex items-center gap-1.5 font-semibold uppercase text-slate-500">
                        <span className={`h-2 w-2 rounded-full ${GROUP_COLOR[g] ?? 'bg-slate-400'}`} />{g}
                      </div>
                      {STEP_CATALOG.filter((c) => c.group === g).map((c) => (
                        <button key={c.type} onClick={() => addStep(c.type)}
                          className="mb-0.5 block w-full rounded px-2 py-1 text-left hover:bg-slate-100 dark:hover:bg-slate-800">
                          + {c.label}
                        </button>
                      ))}
                    </div>
                  ))}
                </div>
              </aside>

              <section className="flex min-w-0 flex-1 flex-col">
                <div className="grid grid-cols-2 gap-2 border-b border-slate-200 p-2 text-xs dark:border-slate-800">
                  <label>Name
                    <input value={spec?.name ?? scenario.name} onChange={(e) => update((s) => ({ ...s, name: e.target.value }), 'name')}
                      className={`mt-0.5 w-full rounded border bg-transparent px-2 py-1 ${generalProblem('name').length ? 'border-red-500' : 'border-slate-300 dark:border-slate-700'}`} />
                    <FieldErrors messages={generalProblem('name')} />
                  </label>
                  <label>Tags (comma separated)
                    <input value={(spec?.tags ?? []).join(', ')}
                      onChange={(e) => update((s) => ({ ...s, tags: e.target.value.split(',').map((t) => t.trim()).filter(Boolean) }), 'tags')}
                      className={`mt-0.5 w-full rounded border bg-transparent px-2 py-1 ${generalProblem('tags').length ? 'border-red-500' : 'border-slate-300 dark:border-slate-700'}`} />
                    <FieldErrors messages={generalProblem('tags')} />
                  </label>
                  <div className="col-span-2 flex flex-wrap items-center gap-3">
                    <span>Viewports:</span>
                    {Object.keys(project.viewports).map((v) => {
                      const checked = !!spec?.viewports.includes(v);
                      const last = checked && spec?.viewports.length === 1;
                      return (
                        <label key={v} className="flex items-center gap-1" title={last ? 'A scenario needs at least one viewport' : undefined}>
                          <input type="checkbox" disabled={last} checked={checked}
                            onChange={(e) => update((s) => ({ ...s, viewports: e.target.checked ? [...s.viewports, v] : s.viewports.filter((x) => x !== v) }))} />{v}
                        </label>
                      );
                    })}
                    <FieldErrors messages={generalProblem('viewports')} />
                  </div>
                  {otherGeneral.length > 0 && (
                    <div className="col-span-2"><FieldErrors messages={otherGeneral.map((g) => `${g.field}: ${g.message}`)} /></div>
                  )}
                </div>

                <ol ref={listRef} tabIndex={0} onKeyDown={onListKey} aria-label="Scenario steps"
                  className="min-h-0 flex-1 overflow-auto p-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-blue-400">
                  {steps.map((st, i) => {
                    const id = idOf(st);
                    const stepProblems = problems?.steps[i];
                    const bad = stepProblems ? Object.values(stepProblems).reduce((n, m) => n + m.length, 0) : 0;
                    const isSel = selSet.has(id);
                    const border = isSel
                      ? `${bad ? 'border-red-500' : 'border-blue-500'} bg-blue-50 dark:bg-slate-800`
                      : bad ? 'border-red-400 dark:border-red-700' : 'border-slate-200 dark:border-slate-800';
                    const group = catalogFor(st.type).group;
                    return (
                      <li key={id} data-step-id={id}
                        draggable
                        onDragStart={() => { dragFrom.current = i; }}
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={() => { if (dragFrom.current !== null) moveTo(dragFrom.current, i); dragFrom.current = null; }}
                        onClick={(e) => clickRow(e, i)}
                        className={`mb-1 flex cursor-pointer select-none items-center gap-2 rounded border px-2 py-1.5 ${border} ${focusId === id && isSel ? 'ring-1 ring-blue-300 dark:ring-blue-800' : ''}`}>
                        <span className="w-6 text-right text-xs text-slate-400">{i + 1}</span>
                        <span title={group} className={`h-2 w-2 shrink-0 rounded-full ${GROUP_COLOR[group] ?? 'bg-slate-400'} ${st.disabled ? 'opacity-40' : ''}`} />
                        <span className="min-w-0 flex-1">
                          <span className={`block truncate ${st.disabled ? 'text-slate-400 line-through' : ''}`}>{summary(st)}</span>
                          {st.note && <span className="block truncate text-xs italic text-slate-500">{st.note}</span>}
                        </span>
                        {bad > 0 && <span title={Object.entries(stepProblems!).map(([f, m]) => `${f || 'step'}: ${m.join(', ')}`).join('\n')}
                          className="rounded bg-red-100 px-1.5 text-[11px] text-red-700 dark:bg-red-950 dark:text-red-300">{bad === 1 ? '1 problem' : `${bad} problems`}</span>}
                        {st.disabled && <span title="Kept in the scenario but skipped when it runs" className="rounded bg-slate-200 px-1.5 text-[11px] text-slate-600 dark:bg-slate-700 dark:text-slate-300">disabled</span>}
                        {'optional' in st && st.optional && <span title="If this step fails, the run logs it and continues" className="rounded bg-slate-100 px-1.5 text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-300">optional</span>}
                        <span className="flex gap-1 text-xs" onClick={(e) => e.stopPropagation()}>
                          <button title="Move up (Alt+↑)" onClick={() => { moveBy(-1, [i]); selectOnly(id); }} className="px-1">↑</button>
                          <button title="Move down (Alt+↓)" onClick={() => { moveBy(1, [i]); selectOnly(id); }} className="px-1">↓</button>
                          <button title="Duplicate (Ctrl+D)" onClick={() => duplicateSteps([i])} className="px-1">⧉</button>
                          <button title="Delete (Del)" onClick={() => removeSteps([i])} className="px-1 text-red-600">×</button>
                        </span>
                      </li>
                    );
                  })}
                  {spec && steps.length === 0 && <li className="p-6 text-center text-slate-500">Add steps from the left, or press / to search. Drag to reorder.</li>}
                </ol>
                <div className="flex items-center gap-3 border-t border-slate-200 px-3 py-2 text-xs dark:border-slate-800">
                  <span className="truncate text-slate-500" title={SHORTCUTS}>Placeholders: {'{{baseUrl}}'}, {'{{env.NAME}}'} · Ctrl+S saves · <span className="underline decoration-dotted">shortcuts</span></span>
                  {problemCount > 0 && (
                    <span className="ml-auto shrink-0 text-red-700 dark:text-red-300">
                      {problemCount === 1 ? '1 problem' : `${problemCount} problems`} to fix before saving
                      {firstBadStep !== null && <> · <button className="underline" onClick={() => selectOnly(idOf(steps[firstBadStep]))}>go to step {firstBadStep + 1}</button></>}
                    </span>
                  )}
                  <button disabled={!canSaveBuilder} onClick={saveBuilder} className={`${problemCount > 0 ? '' : 'ml-auto'} shrink-0 rounded bg-blue-600 px-3 py-1.5 text-white disabled:opacity-40`}>Save revision</button>
                </div>
              </section>

              <aside className="flex w-96 shrink-0 flex-col overflow-auto border-l border-slate-200 p-3 text-xs dark:border-slate-800">
                {selectedIdx.length > 1 ? (
                  <div className="space-y-3">
                    <div className="font-semibold">{selectedIdx.length} steps selected</div>
                    <div className="flex flex-wrap gap-2">
                      <button onClick={() => moveBy(-1)} className={btn}>Move up</button>
                      <button onClick={() => moveBy(1)} className={btn}>Move down</button>
                      <button onClick={() => duplicateSteps()} className={btn}>Duplicate</button>
                      <button onClick={() => toggleDisabled()} className={btn}>{selectedIdx.every((i) => steps[i].disabled) ? 'Enable' : 'Disable'}</button>
                      <button onClick={() => saveGroup(selectedIdx)} className={btn}>Save as group…</button>
                      <button onClick={() => removeSteps()} className={`${btn} text-red-600`}>Delete</button>
                    </div>
                    <p className="text-slate-500">Click a single step to edit its settings. Esc clears the selection.</p>
                  </div>
                ) : current ? (
                  <div ref={formRef}>
                    <StepForm key={idOf(current)} step={current} index={focusIdx} profiles={profileNames} problems={problems?.steps[focusIdx]}
                      onChange={(key, value) => setField(idOf(current), key, value)}
                      live={!!live} checks={checks} onCheck={runChecks} onPick={openPicker}
                      refHeads={refHeads} savedKey={savedKeys.current.get(idOf(current))}
                      groups={stepGroups} onUnlink={() => unlinkGroup(idOf(current))}
                      onDebugTo={() => { setDebugRunTo(focusIdx); setDebugging(true); }} />
                  </div>
                ) : (
                  <p className="text-slate-500">Select a step to edit its settings.</p>
                )}
              </aside>
            </div>
            <div className={`${codeOpen ? 'h-56' : ''} flex shrink-0 flex-col border-t border-slate-200 dark:border-slate-800`}>
              <button onClick={() => setCodeOpen(!codeOpen)} className="flex items-center gap-1 px-3 py-1 text-left text-xs text-slate-500 hover:text-slate-800 dark:hover:text-slate-200">
                <span className="inline-block w-3">{codeOpen ? '▾' : '▸'}</span>Generated code (read-only; this is the file that runs)
              </button>
              {codeOpen && <div className="min-h-0 flex-1"><CodeEditor value={compiled} readOnly /></div>}
            </div>
          </div>
        )}

        {tab === 'code' && (
          <div className="flex min-h-0 flex-1 flex-col">
            <div className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
              Editing here is code editing: Ctrl+S saves a new revision. {loaded?.mode === 'visual'
                ? 'Saving changed code turns this scenario into custom code; the visual builder becomes read-only.'
                : 'This scenario is already custom code.'}
            </div>
            <div className="min-h-0 flex-1">
              <CodeEditor value={code} onChange={(v) => { setCode(v); setCodeDirty(v !== loaded?.content); }} onSave={() => codeDirty && saveCode()} />
            </div>
            <div className="flex justify-end gap-2 border-t border-slate-200 px-3 py-2 dark:border-slate-800">
              <button onClick={() => { setCode(loaded?.content ?? ''); setCodeDirty(false); }} disabled={!codeDirty} className="rounded border border-slate-300 px-3 py-1.5 text-sm disabled:opacity-40 dark:border-slate-700">Discard</button>
              <button onClick={saveCode} disabled={!codeDirty} className="rounded bg-blue-600 px-3 py-1.5 text-sm text-white disabled:opacity-40">Save revision</button>
            </div>
          </div>
        )}

        {tab === 'revisions' && (
          <div className="grid min-h-0 flex-1 grid-cols-[22rem_1fr]">
            <ul className="overflow-auto border-r border-slate-200 text-xs dark:border-slate-800">
              {revisions.map((r) => (
                <li key={r.revision} className="border-b border-slate-100 px-3 py-2 dark:border-slate-900">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">r{r.revision} · {r.mode === 'visual' ? 'visual' : 'code'}</span>
                    <span className="text-slate-500">{new Date(r.created_at).toLocaleString()}</span>
                  </div>
                  <div className="text-slate-500">{r.actor} {r.comment && `· ${r.comment}`}</div>
                  <div className="mt-1 space-x-3">
                    <button onClick={() => view(r.revision)} className="text-blue-600">View</button>
                    <button onClick={() => restore(r.revision)} className="text-blue-600">Restore</button>
                  </div>
                </li>
              ))}
              {revisions.length === 0 && <li className="p-3 text-slate-500">No saved revisions yet.</li>}
            </ul>
            <div className="min-h-0">
              {viewing ? <CodeEditor value={viewing.content} readOnly /> : <p className="p-4 text-slate-500">Select a revision to view its script. Restoring creates a new revision.</p>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** One-line description of a step for the list. */
function summary(st: Step): string {
  const cat = catalogFor(st.type).label;
  const sel = (s: string | undefined) => s || '…';
  switch (st.type) {
    case 'navigate': return `${cat}: ${st.url}`;
    case 'click': case 'hover': case 'assertVisible': return `${cat}: ${sel(st.selector)}`;
    case 'waitForSelector': return `${cat}: ${sel(st.selector)}`;
    case 'type': return `${cat}: ${sel(st.selector)} = "${st.text}"`;
    case 'select': return `${cat}: ${sel(st.selector)} = "${st.value}"`;
    case 'press': return `${cat}: ${st.key}`;
    case 'scroll': return st.selector ? `${cat}: ${st.selector}` : `${cat}: x=${st.x ?? 0}, y=${st.y ?? 0}`;
    case 'waitForState': return `${cat}: ${st.expression}`;
    case 'waitForReady': return st.waitFor?.length ? `${cat}: ${st.waitFor.join(', ')}` : cat;
    case 'authenticate': return `${cat}: ${st.profile}`;
    case 'mockResponse': return `${cat}: ${st.urlIncludes} → ${st.status ?? 200}`;
    case 'mask': return `${cat}: ${st.selectors.join(', ')}`;
    case 'assertText': return `${cat}: ${sel(st.selector)} contains "${st.text}"`;
    case 'capture': return `${cat}: ${st.key}${st.fullPage ? ' (full page)' : ''}${st.element ? ` of ${st.element}` : ''}`;
    case 'customJs': {
      const first = st.code.split('\n').map((l) => l.trim()).find(Boolean);
      return first ? `${cat}: ${first}` : cat;
    }
    case 'check': return `${st.checked === false ? 'Uncheck' : 'Check'}: ${sel(st.selector)}`;
    case 'wait': return `${cat}: ${st.ms ?? 500} ms`;
    case 'setCookie': return `${cat}: ${st.name || '…'}`;
    case 'setStorage': return `${cat}: ${st.storage ?? 'local'}Storage.${st.key || '…'}`;
    case 'assertUrl': return `${cat}: ${st.includes || '…'}`;
    case 'useGroup': return `Use group: ${st.group || '…'} (linked)`;
  }
}

function FieldErrors({ messages }: { messages: string[] }) {
  if (messages.length === 0) return null;
  return <span className="mt-0.5 block text-[12px] text-red-700 dark:text-red-300">{messages.join('; ')}</span>;
}

/** Live-page match counts for a selector field's values. */
function SelectorChecks({ values, checks }: { values: string[]; checks: Record<string, SelectorCheck> }) {
  const shown = values.map((x) => x.trim()).filter((x) => x && checks[x]);
  if (shown.length === 0) return null;
  return (
    <span className="mt-0.5 block space-y-0.5 text-[12px]">
      {shown.map((sel) => {
        const d = describeCheck(checks[sel]);
        return <span key={sel} className={`block ${CHECK_TONE[d.tone]}`}>{d.tone === 'ok' ? '✓' : '⚠'} {values.length > 1 ? <code>{sel}</code> : null}{values.length > 1 ? ': ' : ''}{d.text}</span>;
      })}
    </span>
  );
}

/** Current references for a checkpoint key, and a warning when renaming a key that has references. */
function CheckpointReferences({ stepKey, savedKey, heads }: { stepKey: string; savedKey?: string; heads: RefHead[] }) {
  const mine = heads.filter((h) => h.key === stepKey && h.current_sha256);
  const renamedFrom = savedKey && savedKey !== stepKey ? heads.filter((h) => h.key === savedKey && h.current_sha256) : [];
  return (
    <div className="space-y-2 rounded border border-slate-200 p-2 dark:border-slate-800">
      <div className="text-slate-600 dark:text-slate-300">Current reference</div>
      {renamedFrom.length > 0 && (
        <p className="text-amber-700 dark:text-amber-300">
          Renamed from <code>{savedKey}</code>, which has references ({renamedFrom.map((h) => `${h.viewport} r${h.current_revision}`).join(', ')}).
          The new key starts with no reference; the next run puts its captures up for review.
        </p>
      )}
      {mine.length > 0 ? (
        <div className="flex flex-wrap gap-2">
          {mine.map((h) => (
            <a key={h.id} href={`/api/artifacts/${h.current_sha256}`} target="_blank" rel="noreferrer" title="Open the full image" className="block">
              <img src={thumbUrl(h.current_sha256, 192)!} alt={`${stepKey} ${h.viewport} reference`} loading="lazy"
                className="max-h-28 w-auto rounded border border-slate-200 dark:border-slate-700" />
              <span className="block text-[11px] text-slate-500">{h.viewport} · r{h.current_revision}</span>
            </a>
          ))}
        </div>
      ) : (
        <p className="text-slate-500">No reference yet for <code>{stepKey}</code>. The first run's capture goes to review.</p>
      )}
    </div>
  );
}

function StepForm({ step, index, profiles, problems, onChange, live, checks, onCheck, onPick, refHeads, savedKey, onDebugTo, groups, onUnlink }: {
  step: Step; index: number; profiles: string[]; problems?: Record<string, string[]>; onChange: (key: string, value: unknown) => void;
  /** Whether a live page session is open (selectors are checked against it). */
  live: boolean;
  checks: Record<string, SelectorCheck>;
  onCheck: (selectors: string[]) => void;
  onPick: (key: string, list: boolean) => void;
  refHeads: RefHead[];
  /** The step's checkpoint key as last saved (capture steps). */
  savedKey?: string;
  onDebugTo: () => void;
  groups: Record<string, Step[]>;
  onUnlink: () => void;
}) {
  const fields = FIELDS[step.type] ?? [];
  const get = (k: string) => (step as unknown as Record<string, unknown>)[k];
  const base = 'mt-0.5 w-full rounded border bg-transparent px-2 py-1 mono';
  const known = new Set([...fields.map((f) => f.key), 'note']);
  // Problems on fields the form does not show (and on the step itself) are listed at the top.
  const unplaced = Object.entries(problems ?? {}).filter(([k]) => !known.has(k)).map(([k, m]) => `${k || 'step'}: ${m.join(', ')}`);
  const noteErrs = problems?.note ?? [];
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <span className="font-semibold">{catalogFor(step.type).label}</span>
        <button type="button" onClick={onDebugTo} className="ml-auto text-blue-600 underline"
          title={index === 0 ? 'Open the debugger on this step' : `Open the page, run steps 1–${index} automatically, and stop at this step`}>
          {index === 0 ? 'Debug this step…' : 'Debug up to here…'}
        </button>
      </div>
      <FieldErrors messages={unplaced} />
      {fields.map((f) => {
        const v = get(f.key);
        const errs = problems?.[f.key] ?? [];
        const input = `${base} ${errs.length ? 'border-red-500' : 'border-slate-300 dark:border-slate-700'}`;
        return (
          <label key={f.key} className="block">
            <span className="flex items-center gap-2">
              <span className="text-slate-600 dark:text-slate-300">{f.label}</span>
              {f.selector && (
                <button type="button" onClick={(e) => { e.preventDefault(); onPick(f.key, f.kind === 'list'); }}
                  title={f.kind === 'list' ? 'Pick an element on the live page and add its selector' : 'Pick an element on the live page'}
                  className="ml-auto text-blue-600 underline">{f.kind === 'list' ? '◎ Pick and add' : '◎ Pick'}</button>
              )}
            </span>
            {f.kind === 'text' && <input className={input} placeholder={f.placeholder} value={(v as string) ?? ''}
              onBlur={f.selector && live ? (e) => onCheck([e.target.value]) : undefined}
              onChange={(e) => onChange(f.key, e.target.value === '' && f.optional ? undefined : e.target.value)} />}
            {f.kind === 'number' && <input type="number" className={input} placeholder={f.placeholder} value={v === undefined || v === null ? '' : String(v)}
              // Empty means "use the default", rather than storing 0.
              onChange={(e) => onChange(f.key, e.target.value === '' ? undefined : Number(e.target.value))} />}
            {f.kind === 'textarea' && <textarea rows={4} className={input} placeholder={f.placeholder} value={(v as string) ?? ''} onChange={(e) => onChange(f.key, e.target.value)} />}
            {f.kind === 'list' && <textarea rows={4} className={input} value={((v as string[]) ?? []).join('\n')}
              onBlur={f.selector && live ? () => onCheck((v as string[]) ?? []) : undefined}
              onChange={(e) => onChange(f.key, e.target.value.split('\n').map((x) => x.trim()).filter(Boolean))} />}
            {f.kind === 'bool' && <input type="checkbox" className="mt-1 block" checked={!!v} onChange={(e) => onChange(f.key, e.target.checked)} />}
            {f.kind === 'choice' && (
              <select className={input} value={String(v ?? f.options?.[0]?.[0] ?? '')} onChange={(e) => onChange(f.key, e.target.value)}>
                {f.options?.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
              </select>
            )}
            {f.kind === 'group' && (
              <select className={input} value={String(v ?? '')} onChange={(e) => onChange(f.key, e.target.value)}>
                {!groups[String(v)] && <option value={String(v ?? '')}>{v ? `${String(v)} (missing)` : 'Choose a group…'}</option>}
                {Object.keys(groups).map((g) => <option key={g} value={g}>{g}</option>)}
              </select>
            )}
            {f.kind === 'profile' && (
              <>
                <select className={input} value={(v as string) ?? ''} onChange={(e) => onChange(f.key, e.target.value)}>
                  {!profiles.includes(String(v)) && <option value={String(v ?? '')}>{String(v ?? '')}</option>}
                  {profiles.map((p) => <option key={p} value={p}>{p}</option>)}
                </select>
                {profiles.length === 0 && <span className="text-amber-700 dark:text-amber-300">No sign-in profiles yet. Add one in the project.</span>}
              </>
            )}
            <FieldErrors messages={errs} />
            {f.selector && live && <SelectorChecks values={Array.isArray(v) ? (v as string[]) : typeof v === 'string' ? [v] : []} checks={checks} />}
            {f.hint && <span className="mt-0.5 block text-[12px] text-slate-500">{f.hint}</span>}
          </label>
        );
      })}
      {step.type === 'capture' && <CheckpointReferences stepKey={step.key} savedKey={savedKey} heads={refHeads} />}
      {step.type === 'useGroup' && groups[step.group] && (
        <div className="space-y-1 rounded border border-slate-200 p-2 dark:border-slate-800">
          <div className="flex items-center text-slate-600 dark:text-slate-300">
            <span>Steps in “{step.group}” ({groups[step.group].length})</span>
            <button type="button" onClick={onUnlink} title="Replace this link with copies of the steps, which you can then edit here"
              className="ml-auto text-blue-600 underline">Unlink (insert copies)</button>
          </div>
          <ol className="list-decimal space-y-0.5 pl-5 text-slate-600 dark:text-slate-300">
            {groups[step.group].map((g, k) => <li key={k} className={`truncate ${g.disabled ? 'line-through opacity-60' : ''}`}>{summary(g)}</li>)}
          </ol>
          <p className="text-slate-500">To change the group, edit copies of its steps and save them as a group with the same name.</p>
        </div>
      )}
      <label className="block">
        <span className="text-slate-600 dark:text-slate-300">Note (optional)</span>
        <input className={`${base.replace(' mono', '')} ${noteErrs.length ? 'border-red-500' : 'border-slate-300 dark:border-slate-700'}`}
          placeholder="Why this step is here" maxLength={200} value={step.note ?? ''}
          onChange={(e) => onChange('note', e.target.value === '' ? undefined : e.target.value)} />
        <FieldErrors messages={noteErrs} />
        <span className="mt-0.5 block text-[12px] text-slate-500">Shown in the step list and written as a comment in the generated code.</span>
      </label>
      <div className="space-y-3 border-t border-slate-200 pt-3 dark:border-slate-800">
        {supportsOptional(step.type) && (
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5" checked={!!get('optional')} onChange={(e) => onChange('optional', e.target.checked || undefined)} />
            <span>
              <span className="font-medium">Optional step</span>
              <span className="block text-slate-500">If it fails (for example a cookie banner that is not always shown), the run logs it and continues instead of failing.</span>
            </span>
          </label>
        )}
        <label className="flex items-start gap-2">
          <input type="checkbox" className="mt-0.5" checked={!!step.disabled} onChange={(e) => onChange('disabled', e.target.checked || undefined)} />
          <span>
            <span className="font-medium">Disabled</span>
            <span className="block text-slate-500">Kept in the scenario but skipped when it runs (Ctrl+/ in the step list).</span>
          </span>
        </label>
      </div>
    </div>
  );
}
