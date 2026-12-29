import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { confirmDialog, promptDialog } from '../components/Dialogs';
import { Icon } from '../components/Icon';
import { Recorder } from '../components/Recorder';
import { SelectorPicker, checkSelector, type LiveSession, type SelectorCheck } from '../components/SelectorPicker';
import { api, ApiError } from '../lib/api';
import { setEnvNames } from '../lib/editorEnv';
import { TableDialog } from '../projects/TableDialog';
import { plural } from '../lib/format';
import { useModal } from '../lib/modal';
import { useIsPhone, usePersisted, useTitle } from '../lib/prefs';
import { Button, Check, cx, EmptyState, Field, IconButton, Input, Loading, Menu, Notice, Popover, Segmented, Sheet, type MenuEntry } from '../ui';
import { expandGroups, linkKeyCollisions, specProblems, uniqueCheckpointKey, withUniqueCheckpointKeys, type Step, type StepType } from '../../shared/steps';
import { AddStep } from './AddStep';
import { CodePanel } from './CodePanel';
import {
  catalogFor, cleanSpec, DEFAULT_SPEC, FIELDS, idOf, isEditable, SHORTCUTS, strip, tag,
  type ProjectContext, type RefHead, type Revision, type ScenarioRef, type ScriptResponse, type Spec, type Tab, type Tagged,
} from './model';
import { Revisions } from './Revisions';
import { StepForm } from './StepForm';
import { StepList } from './StepList';
import { useSpecHistory } from './useSpecHistory';

/**
 * Edits one scenario: its steps, or its code. It covers the whole window, so that leaving goes through `close`,
 * which asks before unsaved changes are lost.
 */
export function ScenarioStudio({ scenario, project, onClose, onChanged }: {
  scenario: ScenarioRef; project: ProjectContext; onClose: () => void; onChanged: () => void;
}) {
  const [failure, onError] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<ScriptResponse | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // A message such as "Saved as revision 3" is out of date once the spec changes again.
  const { spec, replaceSpec, reset, update, undo, redo, size: histSize } = useSpecHistory(() => setNotice(null));
  const phone = useIsPhone();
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
  const [recording, setRecording] = useState(false);
  const [debugging, setDebugging] = useState(false);
  const [tabling, setTabling] = useState(false);
  const [stepGroups, setStepGroups] = useState<Record<string, Step[]>>(project.stepGroups);
  const [detailsOpen, setDetailsOpen] = useState(false);
  /** Phone only: the settings of the chosen step cover the list. */
  const [formOpen, setFormOpen] = useState(false);
  const [codeOpen, setCodeOpen] = usePersisted<boolean>('vr.builder.codeOpen', false);
  const listRef = useRef<HTMLOListElement>(null);
  const addRef = useRef<HTMLSpanElement>(null);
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

  const selectOnly = (id: number | null) => { setSelIds(id === null ? [] : [id]); setFocusId(id); anchorRef.current = id; };

  const load = useCallback(async () => {
    const r = await api<ScriptResponse>(`/api/scenarios/${scenario.id}/script`);
    // Hand-written scripts cannot be shown in the builder; open them straight in the code editor the first time.
    if (!openedRef.current) { openedRef.current = true; if (r.mode !== 'visual') setTab('code'); }
    setLoaded(r);
    setCode(r.content);
    setCodeDirty(false);
    const next = r.mode === 'visual' && r.spec ? { ...r.spec, steps: r.spec.steps.map(tag) } : null;
    reset(next);
    setSaved(next ? JSON.stringify(cleanSpec(next)) : null);
    savedKeys.current = new Map((next?.steps ?? []).flatMap((st) => (st.type === 'capture' ? [[idOf(st), st.key] as [number, string]] : [])));
    api<RefHead[]>(`/api/references?scenarioId=${scenario.id}`).then(setRefHeads).catch(() => setRefHeads([]));
    setSelIds([]); setFocusId(null); anchorRef.current = null;
    setIssues([]);
    api<Revision[]>(`/api/scenarios/${scenario.id}/revisions`).then(setRevisions).catch(() => undefined);
  }, [scenario.id, reset]);

  useEffect(() => { load().catch((e) => onError(e.message)); }, [load]);

  const readOnly = loaded?.mode === 'code' && spec === null;
  const dirty = useMemo(() => !!spec && JSON.stringify(cleanSpec(spec)) !== saved, [spec, saved]);
  const steps = useMemo(() => spec?.steps ?? [], [spec]);
  const selSet = useMemo(() => new Set(selIds), [selIds]);
  /** Indices of the selected steps, in list order. */
  const selectedIdx = useMemo(() => steps.flatMap((s, i) => (selSet.has(idOf(s)) ? [i] : [])), [steps, selSet]);
  const focusIdx = focusId === null ? -1 : steps.findIndex((s) => idOf(s) === focusId);

  // Validated in the browser with the same schema the server uses, so problems show as you type.
  const table = loaded?.table ?? null;
  const problems = useMemo(() => (spec ? specProblems(cleanSpec(spec), stepGroups, table?.columns ?? null) : null), [spec, stepGroups, table]);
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
  }, [spec, problemCount, codeOpen, scenario.id, table]);

  // ---------- Editing ----------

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

  useTitle(2, scenario.name);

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
      setFormOpen(true);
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
    onError(null);
    try {
      // Steps keep their id while they are edited, so a changed key is told from a step that was replaced.
      const renames = spec.steps.flatMap((st) => {
        const from = st.type === 'capture' ? savedKeys.current.get(idOf(st)) : undefined;
        return st.type === 'capture' && from && from !== st.key.trim() ? [{ from, to: st.key.trim() }] : [];
      });
      const put = (moved: typeof renames) => api<{ revision: number }>(`/api/scenarios/${scenario.id}/steps`, { method: 'PUT', body: { spec: cleanSpec(spec), comment: '', renames: moved } });
      let moved = renames;
      const r = await put(renames).catch(async (e) => {
        if (!(e instanceof ApiError && e.status === 409 && renames.length)) throw e;
        if (!(await confirmDialog({ title: 'Save without moving the references?', message: `${e.message}.\n\nYou can save anyway: renamed checkpoints then use whatever references their new key has, and those of the old key stay under the old name.`, confirmLabel: 'Save anyway' }))) return null;
        moved = [];
        return put([]);
      });
      if (!r) return;
      setNotice(`Saved as revision ${r.revision}.${moved.length ? ` Renamed ${moved.map((m) => `"${m.from}" to "${m.to}"`).join(', ')}; references moved along.` : ''}`);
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
      if (e.defaultPrevented || document.activeElement?.closest('[role="menu"], [role="alertdialog"]')) return;
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && k === 's') { e.preventDefault(); void keysRef.current.save(); return; }
      if (isEditable(e.target)) return;
      if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) keysRef.current.redo(); else keysRef.current.undo(); }
      else if (mod && k === 'y') { e.preventDefault(); keysRef.current.redo(); }
      else if (!mod && !e.altKey && e.key === '/') { e.preventDefault(); addRef.current?.querySelector('button')?.click(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tab, readOnly, recording, debugging, picker]);

  const saveCode = async () => {
    onError(null);
    try {
      const r = await api<{ revision: number; mode: string }>(`/api/scenarios/${scenario.id}/script`, { method: 'PUT', body: { content: code, comment: '' } });
      setNotice(`Saved as revision ${r.revision} (${r.mode === 'visual' ? 'visual' : 'custom code'})`);
      onChanged();
      await load();
    } catch (e) {
      onError((e as Error).message);
    }
  };

  /** The table is saved by itself, so edits of the steps that are not saved yet stay. */
  const afterTable = async () => {
    try {
      const r = await api<ScriptResponse>(`/api/scenarios/${scenario.id}/script`);
      setLoaded(r);
      if (!codeDirty) setCode(r.content);
      setRevisions(await api<Revision[]>(`/api/scenarios/${scenario.id}/revisions`));
    } catch (e) { onError((e as Error).message); }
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
  const firstBadStep = useMemo(() => {
    const idx = Object.keys(problems?.steps ?? {}).map(Number);
    return idx.length ? Math.min(...idx) : null;
  }, [problems]);
  const generalProblem = (field: string) => problems?.general.filter((g) => g.field === field || g.field.startsWith(`${field}.`)).map((g) => g.message) ?? [];
  const otherGeneral = problems?.general.filter((g) => !['name', 'tags', 'viewports'].some((f) => g.field === f || g.field.startsWith(`${f}.`))) ?? [];
  const showDetails = detailsOpen || (problems?.general.length ?? 0) > 0;
  const rootRef = useModal<HTMLDivElement>();

  const addGroup = (name: string, link: boolean) => {
    if (link) {
      const clash = linkKeyCollisions(stepGroups[name], steps, stepGroups);
      insert([{ type: 'useGroup', group: name }]);
      setNotice(clash.length
        ? `Linked group "${name}". Its checkpoint ${clash.length === 1 ? 'key' : 'keys'} ${clash.map((k) => `"${k}"`).join(', ')} ${clash.length === 1 ? 'is' : 'are'} already used in this scenario: rename the scenario's ${clash.length === 1 ? 'step' : 'steps'} or insert a copy instead, or saving will fail.`
        : `Linked group "${name}".`);
      return;
    }
    const { steps: copy, renamed } = withUniqueCheckpointKeys(stepGroups[name], steps, stepGroups);
    insert(copy);
    setNotice(`Inserted a copy of group "${name}".${renamed.length ? ` Renamed checkpoint ${renamed.map(([a, b]) => `"${a}" to "${b}"`).join(', ')} because the scenario already uses ${renamed.length === 1 ? 'that key' : 'those keys'}.` : ''}`);
  };
  const names = Object.keys(stepGroups);
  const groupItems: MenuEntry[] = [
    { label: selectedIdx.length > 1 ? `Save ${selectedIdx.length} selected steps as a group…` : 'Save steps as a group…', disabled: steps.length === 0, onSelect: () => void saveGroup(selectedIdx) },
    ...(names.length ? [
      { heading: 'Link: follows later changes to the group' }, ...names.map((g) => ({ label: g, onSelect: () => addGroup(g, true) })),
      { heading: 'Insert a copy to edit freely' }, ...names.map((g) => ({ label: `${g} (copy)`, onSelect: () => addGroup(g, false) })),
    ] : []),
  ];
  const debug = (runTo?: number) => { setDebugRunTo(runTo); setDebugging(true); };
  const disconnect = () => { const id = live?.id; setLive(null); if (id) void api(`/api/recorder/sessions/${id}`, { method: 'DELETE' }).catch(() => undefined); };

  const building = tab === 'builder' && !readOnly && !!spec;
  const canSave = tab === 'code' ? codeDirty : canSaveBuilder;
  const settings = selectedIdx.length > 1 ? (
    <div className="space-y-3">
      <h2 className="font-semibold">{selectedIdx.length} steps selected</h2>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => moveBy(-1)}>Move up</Button>
        <Button size="sm" onClick={() => moveBy(1)}>Move down</Button>
        <Button size="sm" onClick={() => duplicateSteps()}>Duplicate</Button>
        <Button size="sm" onClick={() => toggleDisabled()}>{selectedIdx.every((i) => steps[i].disabled) ? 'Enable' : 'Disable'}</Button>
        <Button size="sm" onClick={() => saveGroup(selectedIdx)}>Save as a group…</Button>
        <Button size="sm" variant="danger-quiet" onClick={() => removeSteps()}>Delete</Button>
      </div>
      <p className="text-sm text-muted">Choose a single step to edit its settings. Esc clears the selection.</p>
    </div>
  ) : current ? (
    <div ref={formRef}>
      <StepForm key={idOf(current)} step={current} index={focusIdx} profiles={profileNames} problems={problems?.steps[focusIdx]}
        onChange={(key, value) => setField(idOf(current), key, value)}
        live={!!live} checks={checks} onCheck={runChecks} onPick={phone ? undefined : openPicker}
        refHeads={refHeads} savedKey={savedKeys.current.get(idOf(current))}
        table={table} groups={stepGroups} onUnlink={() => unlinkGroup(idOf(current))}
        onDebugTo={phone ? undefined : () => debug(focusIdx)} />
    </div>
  ) : null;

  /** What belongs to the scenario and not to a step. */
  const details = spec && (
    <div className="grid gap-3 sm:max-md:grid-cols-2">
      <Field label="Name" error={generalProblem('name').join('; ')}><Input value={spec.name} invalid={generalProblem('name').length > 0} onChange={(e) => update((s) => ({ ...s, name: e.target.value }), 'name')} /></Field>
      <Field label="Tags, separated by commas" error={generalProblem('tags').join('; ')}>
        <Input value={spec.tags.join(', ')} invalid={generalProblem('tags').length > 0} onChange={(e) => update((s) => ({ ...s, tags: e.target.value.split(',').map((t) => t.trim()).filter(Boolean) }), 'tags')} />
      </Field>
      <fieldset className="sm:max-md:col-span-2"><legend className="mb-1 text-sm text-muted">Viewports</legend>
        <div className="flex flex-wrap gap-x-4 gap-y-1">
          {Object.keys(project.viewports).map((v) => {
            const checked = spec.viewports.includes(v);
            const last = checked && spec.viewports.length === 1;
            return <Check key={v} label={v} disabled={last} title={last ? 'A scenario needs at least one viewport' : undefined} checked={checked}
              onChange={(e) => update((s) => ({ ...s, viewports: e.target.checked ? [...s.viewports, v] : s.viewports.filter((x) => x !== v) }))} />;
          })}
        </div>
        {[...generalProblem('viewports'), ...otherGeneral.map((g) => `${g.field}: ${g.message}`)].map((m) => <p key={m} className="text-sm text-bad">{m}</p>)}
      </fieldset>
      <div className="sm:max-md:col-span-2"><h3 className="mb-1 text-sm text-muted">Table</h3>
        <p>{table ? <>Runs for {plural(table.rows.length, 'row')}, with {table.columns.map((c, i) => <span key={c}>{i > 0 && ', '}<code className="mono">{`{{row.${c}}}`}</code></span>)}.</> : 'Runs once. With a table, it runs for every row.'}</p>
        <Button size="sm" onClick={() => setTabling(true)} className="mt-1.5">{table ? 'Change table' : 'Add a table'}</Button>
      </div>
    </div>
  );

  return (
    <div ref={rootRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={`Scenario ${scenario.name}`} className="fixed inset-0 z-40 flex flex-col bg-canvas outline-none">
      {debugging && spec && (
        <Recorder projectId={project.projectId} environments={Object.keys(project.environments)} viewports={Object.keys(project.viewports)}
          debugSteps={steps.map(strip)} startGroup={scenario.start_group} table={table}
          runTo={debugRunTo}
          defaultViewport={spec.viewports[0]}
          onApply={applyDebugChanges}
          onClose={() => { setDebugging(false); setDebugRunTo(undefined); }}
          onAppend={() => undefined} />
      )}
      {tabling && <TableDialog scenario={{ id: scenario.id, name: spec?.name || scenario.name }} onClose={() => setTabling(false)} onSaved={(m) => { setTabling(false); setNotice(m); onChanged(); void afterTable(); }} />}
      {picker && pickerStep >= 0 && (
        <SelectorPicker projectId={project.projectId} environments={Object.keys(project.environments)} viewports={Object.keys(project.viewports)}
          defaultViewport={spec?.viewports[0]}
          live={live} onLive={setLive} startGroup={scenario.start_group} table={table}
          prepSteps={steps.slice(0, pickerStep).map(strip)}
          startPath={startPathBefore(pickerStep)}
          initial={picker.list ? '' : String((steps[pickerStep] as unknown as Record<string, unknown>)[picker.key] ?? '')}
          title={`Pick a selector for step ${pickerStep + 1}: ${catalogFor(steps[pickerStep].type).label}`}
          onPick={onPicked}
          onClose={() => setPicker(null)} />
      )}
      {recording && (
        <Recorder projectId={project.projectId} environments={Object.keys(project.environments)} viewports={Object.keys(project.viewports)}
          startGroup={scenario.start_group} table={table}
          onClose={() => setRecording(false)}
          onAppend={(recorded) => { update((sp) => ({ ...sp, steps: [...sp.steps, ...recorded.map(tag)] })); setNotice(`Added ${plural(recorded.length, 'recorded step')}. Save to keep them.`); }} />
      )}

      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line px-2 py-2 md:px-3">
        <IconButton icon="chevronLeft" label="Back to the project" onClick={() => void close()} />
        <div className="min-w-0 flex-1 md:flex-none md:max-w-72">
          <h1 className="truncate font-semibold" title={scenario.script_path}>{spec?.name || scenario.name}</h1>
          <div className="truncate text-sm text-muted">{dirty || codeDirty ? 'Unsaved changes' : loaded ? `${loaded.mode === 'visual' ? 'Built from steps' : 'Custom code'}${scenario.start_group ? `, starts with ${scenario.start_group}` : ''}` : '…'}</div>
        </div>
        <Segmented label="View" value={tab} onChange={setTab} className="order-last w-full md:order-none md:mx-auto md:w-auto"
          options={[{ id: 'builder', label: 'Steps' }, { id: 'code', label: 'Code' }, { id: 'revisions', label: 'History' }]} />
        <div className="flex items-center gap-1">
          {building && (
            <>
              <IconButton icon="undo" label="Undo" title="Undo (Ctrl+Z)" disabled={histSize.undo === 0} onClick={undo} />
              <IconButton icon="redo" label="Redo" title="Redo (Ctrl+Y or Ctrl+Shift+Z)" disabled={histSize.redo === 0} onClick={redo} />
              {!phone && (
                <>
                  <Button variant="ghost" onClick={() => setRecording(true)} title="Use the page in a live browser and turn what you do into steps">Record</Button>
                  <Button variant="ghost" disabled={steps.length === 0} onClick={() => debug()} title="Run the steps one at a time on the live page">Debug</Button>
                </>
              )}
              {phone
                ? <Menu iconOnly="more" label="More actions" items={[{ label: 'Record (needs a larger screen)', disabled: true, onSelect: () => undefined }, { label: 'Debug (needs a larger screen)', disabled: true, onSelect: () => undefined }, 'separator', ...groupItems]} />
                : <Menu variant="ghost" label="Groups" items={groupItems} />}
            </>
          )}
          {tab === 'code' && codeDirty && <Button variant="ghost" onClick={() => { setCode(loaded?.content ?? ''); setCodeDirty(false); }}>Discard</Button>}
          {tab !== 'revisions' && <Button variant="primary" disabled={!canSave} onClick={tab === 'code' ? saveCode : saveBuilder} title="Save as a new revision (Ctrl+S)" className="ml-1">Save</Button>}
        </div>
      </header>

      <div className="shrink-0 space-y-1 px-3 pt-2 empty:hidden">
        {issues.length > 0 && <Notice tone="bad">{issues.map((m, k) => <div key={k}>{m}</div>)}</Notice>}
        {failure && <Notice tone="bad" onDismiss={() => onError(null)}>{failure}</Notice>}
        {notice && <Notice tone="ok" role="status" onDismiss={() => setNotice(null)}>{notice}</Notice>}
        {building && problemCount > 0 && (
          <Notice tone="warn" action={firstBadStep !== null && <Button size="sm" variant="link" onClick={() => { selectOnly(idOf(steps[firstBadStep])); setFormOpen(true); }}>Go to step {firstBadStep + 1}</Button>}>
            {plural(problemCount, 'problem')} to fix before saving
          </Notice>
        )}
        {building && live && (
          <Notice tone="info" action={<Button size="sm" variant="link" onClick={disconnect}>Disconnect</Button>}>Selectors are checked against the live page ({live.environment}, {live.viewport}).</Notice>
        )}
      </div>

      {!loaded && !failure && <Loading what="the scenario" />}

      {tab === 'builder' && readOnly && (
        <EmptyState title="This scenario is custom code" action={(
          <>
            <Button variant="primary" onClick={() => setTab('code')}>Open the code</Button>
            <Button onClick={keepCodeAsStep} title="The body of run() becomes one Custom JavaScript step you can add steps around">Keep the code as one step</Button>
            <Button onClick={() => replaceSpec(DEFAULT_SPEC(scenario.name))}>Start over with steps</Button>
          </>
        )}>
          It was {loaded?.reason === 'edited-after-generation' ? 'edited by hand after it was built from steps' : 'written by hand'}, so it cannot be shown as steps.
          Nothing changes until you save, and the current code stays in the history.
        </EmptyState>
      )}

      {building && spec && (
        <>
          <div className="flex min-h-0 flex-1">
            <section aria-label="Steps" className="flex min-w-0 flex-1 flex-col bg-page">
              <div className="flex shrink-0 flex-wrap items-center gap-2 px-3 pt-2">
                <AddStep onAdd={(type) => { addStep(type); listRef.current?.focus(); }} buttonBox={addRef} />
                {phone && <Button variant="ghost" aria-expanded={showDetails} onClick={() => setDetailsOpen(!showDetails)} className="min-w-0 shrink text-muted" title="Name, tags and viewports">
                  <Icon name={showDetails ? 'chevronDown' : 'chevronRight'} size={14} />
                  <span className="truncate">{[spec.viewports.join(', '), ...spec.tags.map((t) => `#${t}`)].filter(Boolean).join(' · ') || 'Name, tags and viewports'}</span>
                </Button>}
                {/* A larger screen shows them beside the steps while no step is chosen. */}
                {!phone && <Button variant="ghost" className="text-muted" aria-pressed={!settings} onClick={() => { setSelIds([]); setFocusId(null); }}>Scenario settings</Button>}
                {!phone && <Popover className="ml-auto" iconOnly="keyboard" label="Keyboard shortcuts" panel={() => <ul className="space-y-1 p-3 text-sm">{SHORTCUTS.split(' · ').map((s) => <li key={s}>{s}</li>)}<li className="text-muted">Placeholders: {'{{baseUrl}}'}, {'{{env.NAME}}'}</li></ul>} />}
              </div>
              {phone && showDetails && <div className="mx-3 mt-2 shrink-0 rounded-lg border border-line bg-canvas p-3">{details}</div>}
              <StepList listRef={listRef} steps={steps} selected={selSet} focusId={focusId} problems={problems?.steps} onKeyDown={onListKey} onClickRow={clickRow} onMoveTo={moveTo}
                onMove={(dir, i) => { const id = idOf(steps[i]); moveBy(dir, [i]); selectOnly(id); }} onDuplicate={(i) => duplicateSteps([i])} onToggle={(i) => toggleDisabled([i])} onRemove={(i) => removeSteps([i])} />
            </section>
            {!phone && (
              <aside aria-label="Step settings" className="w-80 shrink-0 overflow-auto border-l border-line bg-canvas p-4 xl:w-96">
                {(!settings || (problems?.general.length ?? 0) > 0) && (
                  <section aria-label="Scenario settings" className={cx(settings && 'mb-5 border-b border-line pb-5')}>
                    <h2 className="mb-3 font-semibold">Scenario settings</h2>
                    {details}
                    {!settings && <p className="mt-5 text-sm text-muted">Choose a step to edit its settings.</p>}
                  </section>
                )}
                {settings}
              </aside>
            )}
            {phone && formOpen && settings && <Sheet title="Step settings" onClose={() => setFormOpen(false)}><div className="p-4">{settings}</div></Sheet>}
          </div>
          {!phone && (
            <div className={`${codeOpen ? 'h-56' : ''} flex shrink-0 flex-col border-t border-line`}>
              <button onClick={() => setCodeOpen(!codeOpen)} aria-expanded={codeOpen} className="ctl flex items-center gap-1.5 px-3 py-1.5 text-left text-sm text-muted hover:text-fg">
                <Icon name={codeOpen ? 'chevronDown' : 'chevronRight'} size={14} />Generated code (read-only; this is the file that runs)
              </button>
              {codeOpen && <div className="min-h-0 flex-1"><CodePanel plain={false} value={compiled} readOnly /></div>}
            </div>
          )}
        </>
      )}

      {tab === 'code' && loaded && (
        <div className="flex min-h-0 flex-1 flex-col pt-2">
          {phone ? <Notice tone="info" className="mx-3 mb-2">Code can be read here. Use a larger screen to edit it.</Notice>
            : loaded.mode === 'visual' && <Notice tone={codeDirty ? 'warn' : 'info'} className="mx-3 mb-2">{codeDirty ? 'Saving this turns the scenario into custom code. It can then no longer be edited as steps.' : 'This file is generated from the steps. Changing it here turns the scenario into custom code.'}</Notice>}
          <div className="min-h-0 flex-1">
            <CodePanel plain={phone} value={code} onChange={(v) => { setCode(v); setCodeDirty(v !== loaded.content); }} onSave={() => codeDirty && void saveCode()} />
          </div>
        </div>
      )}

      {tab === 'revisions' && <Revisions revisions={revisions} viewing={viewing} plain={phone} onView={(rev) => { view(rev).catch((e: Error) => onError(e.message)); }} onRestore={(rev) => void restore(rev)} />}
    </div>
  );
}
