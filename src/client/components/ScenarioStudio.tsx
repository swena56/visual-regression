import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { setEnvNames } from '../lib/monaco';
import { CodeEditor } from './CodeEditor';
import { Recorder } from './Recorder';
import { STEP_CATALOG, type Step, type StepType } from '../../shared/steps';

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
interface ScriptResponse { scriptPath: string; content: string; mode: 'visual' | 'code'; reason?: string; spec?: Spec }

type FieldKind = 'text' | 'number' | 'textarea' | 'list' | 'bool' | 'profile';
interface Field { key: string; label: string; kind: FieldKind; hint?: string }

const FIELDS: Partial<Record<StepType, Field[]>> = {
  navigate: [{ key: 'url', label: 'URL', kind: 'text', hint: 'Path starting with / uses the environment base URL. {{env.NAME}} is allowed.' }],
  click: [{ key: 'selector', label: 'Selector', kind: 'text', hint: 'Prefer data-testid, e.g. [data-testid="checkout"]' }],
  type: [
    { key: 'selector', label: 'Selector', kind: 'text' },
    { key: 'text', label: 'Text', kind: 'text', hint: 'Sets the field value. {{env.NAME}} resolves at run time.' },
  ],
  select: [{ key: 'selector', label: 'Select element', kind: 'text' }, { key: 'value', label: 'Option value', kind: 'text' }],
  hover: [{ key: 'selector', label: 'Selector', kind: 'text' }],
  press: [{ key: 'key', label: 'Key', kind: 'text', hint: 'e.g. Enter, Tab, Escape, ArrowDown' }],
  scroll: [
    { key: 'selector', label: 'Element (optional)', kind: 'text', hint: 'Leave empty to scroll the window to x/y' },
    { key: 'x', label: 'X', kind: 'number' }, { key: 'y', label: 'Y', kind: 'number' },
  ],
  waitForSelector: [{ key: 'selector', label: 'Selector', kind: 'text' }, { key: 'timeoutMs', label: 'Timeout (ms)', kind: 'number' }],
  waitForState: [
    { key: 'expression', label: 'JavaScript expression (true when ready)', kind: 'textarea', hint: 'e.g. window.__appReady === true' },
    { key: 'timeoutMs', label: 'Timeout (ms)', kind: 'number' },
  ],
  waitForReady: [{ key: 'waitFor', label: 'Required selectors (one per line)', kind: 'list' }],
  authenticate: [{ key: 'profile', label: 'Sign-in profile', kind: 'profile' }],
  mockResponse: [
    { key: 'urlIncludes', label: 'URL contains', kind: 'text' },
    { key: 'status', label: 'Status', kind: 'number' },
    { key: 'contentType', label: 'Content type', kind: 'text' },
    { key: 'body', label: 'Body', kind: 'textarea' },
  ],
  mask: [{ key: 'selectors', label: 'Selectors to mask (one per line)', kind: 'list' }],
  assertVisible: [{ key: 'selector', label: 'Selector', kind: 'text' }],
  assertText: [{ key: 'selector', label: 'Selector', kind: 'text' }, { key: 'text', label: 'Must contain', kind: 'text' }],
  capture: [
    { key: 'key', label: 'Checkpoint key', kind: 'text', hint: 'Stable identifier. Changing it creates new references.' },
    { key: 'fullPage', label: 'Full page', kind: 'bool' },
    { key: 'element', label: 'Element only (optional selector)', kind: 'text' },
    { key: 'mask', label: 'Mask selectors (one per line)', kind: 'list' },
  ],
  customJs: [{ key: 'code', label: 'JavaScript (runs inside run())', kind: 'textarea' }],
};

const DEFAULT_SPEC = (name: string): Spec => ({ name, tags: [], viewports: ['desktop'], steps: [] });

export function ScenarioStudio({ scenario, project, onClose, onChanged, onError }: {
  scenario: ScenarioRef; project: ProjectContext; onClose: () => void; onChanged: () => void; onError: (m: string) => void;
}) {
  const [loaded, setLoaded] = useState<ScriptResponse | null>(null);
  const [spec, setSpec] = useState<Spec | null>(null);
  const [dirty, setDirty] = useState(false);
  const [tab, setTab] = useState<Tab>('builder');
  const [selected, setSelected] = useState<number | null>(null);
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

  useEffect(() => {
    setEnvNames(Object.keys(project.env ?? {}));
  }, [project.env]);

  const load = useCallback(async () => {
    const r = await api<ScriptResponse>(`/api/scenarios/${scenario.id}/script`);
    setLoaded(r);
    setCode(r.content);
    setCodeDirty(false);
    setDirty(false);
    setSpec(r.mode === 'visual' && r.spec ? r.spec : null);
    setSelected(null);
    setIssues([]);
    api<Revision[]>(`/api/scenarios/${scenario.id}/revisions`).then(setRevisions).catch(() => undefined);
  }, [scenario.id]);

  useEffect(() => { load().catch((e) => onError(e.message)); }, [load]);

  const readOnly = loaded?.mode === 'code' && spec === null;

  // Live generated code for the builder.
  useEffect(() => {
    if (!spec) return;
    const t = setTimeout(() => {
      api<{ content: string }>(`/api/scenarios/${scenario.id}/steps/compile`, { body: { spec } })
        .then((r) => setCompiled(r.content))
        .catch(() => setCompiled('// fix the highlighted issues to see generated code'));
    }, 350);
    return () => clearTimeout(t);
  }, [spec, scenario.id]);

  const update = (fn: (s: Spec) => Spec) => {
    setSpec((cur) => (cur ? fn(cur) : cur));
    setDirty(true);
  };

  const addStep = (type: StepType) => {
    const def = STEP_CATALOG.find((c) => c.type === type)!.defaults;
    const copy = JSON.parse(JSON.stringify(def)) as Step;
    update((s) => {
      const at = selected === null ? s.steps.length : selected + 1;
      const steps = [...s.steps.slice(0, at), copy, ...s.steps.slice(at)];
      return { ...s, steps };
    });
    setSelected(selected === null ? (spec?.steps.length ?? 0) : selected + 1);
  };

  const move = (i: number, to: number) => {
    if (to < 0 || !spec || to >= spec.steps.length) return;
    update((s) => {
      const steps = [...s.steps];
      const [item] = steps.splice(i, 1);
      steps.splice(to, 0, item);
      return { ...s, steps };
    });
    setSelected(to);
  };

  const duplicate = (i: number) => {
    update((s) => {
      const copy = JSON.parse(JSON.stringify(s.steps[i])) as Step;
      // Checkpoint keys must stay unique.
      if (copy.type === 'capture') copy.key = `${copy.key}-copy`;
      return { ...s, steps: [...s.steps.slice(0, i + 1), copy, ...s.steps.slice(i + 1)] };
    });
    setSelected(i + 1);
  };

  const remove = (i: number) => {
    update((s) => ({ ...s, steps: s.steps.filter((_, k) => k !== i) }));
    setSelected(null);
  };

  const setField = (i: number, key: string, value: unknown) => {
    update((s) => ({
      ...s,
      steps: s.steps.map((st, k) => (k === i ? ({ ...st, [key]: value } as Step) : st)),
    }));
  };

  const saveBuilder = async () => {
    if (!spec) return;
    try {
      const r = await api<{ revision: number }>(`/api/scenarios/${scenario.id}/steps`, { method: 'PUT', body: { spec, comment: '' } });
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
    if (!window.confirm(`Restore revision ${rev}? It becomes a new revision; the current version stays in history.`)) return;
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

  const close = () => {
    if ((dirty || codeDirty) && !window.confirm('Discard unsaved changes?')) return;
    onClose();
  };

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty || codeDirty) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, codeDirty]);

  const profileNames = useMemo(() => Object.keys(project.authProfiles ?? {}), [project.authProfiles]);
  const current = spec && selected !== null ? spec.steps[selected] : null;
  const groups = useMemo(() => Array.from(new Set(STEP_CATALOG.map((c) => c.group))), []);

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-4">
      {debugging && spec && (
        <Recorder projectId={project.projectId} environments={Object.keys(project.environments)} viewports={Object.keys(project.viewports)}
          debugSteps={spec.steps}
          onClose={() => setDebugging(false)}
          onAppend={() => undefined} />
      )}
      {recording && (
        <Recorder projectId={project.projectId} environments={Object.keys(project.environments)} viewports={Object.keys(project.viewports)}
          onClose={() => setRecording(false)}
          onAppend={(steps) => { update((sp) => ({ ...sp, steps: [...sp.steps, ...steps] })); setNotice(`Added ${steps.length} recorded step(s). Save a revision to keep them.`); }} />
      )}
      <div className="flex h-full max-h-[94vh] w-full max-w-7xl flex-col rounded-lg bg-white shadow-xl dark:bg-slate-900">
        <header className="flex items-center justify-between border-b border-slate-200 px-4 py-2 dark:border-slate-800">
          <div>
            <div className="font-semibold">{scenario.name}</div>
            <div className="mono text-xs text-slate-500">
              {scenario.script_path} · {loaded?.mode === 'visual' ? 'visual builder' : 'custom code'}
              {(dirty || codeDirty) && ' · unsaved changes'}
              {notice && !dirty && !codeDirty && ` · ${notice}`}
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

        {tab === 'builder' && (
          <div className="flex min-h-0 flex-1 flex-col">
            {readOnly && (
              <div className="border-b border-amber-300 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
                <b>Custom code:</b> this script was {loaded?.reason === 'edited-after-generation' ? 'edited by hand after the builder generated it' : 'written by hand'}, so the visual builder cannot represent it and is read-only.
                Edit it in the Code tab. To use the builder again, <button className="underline" onClick={() => { setSpec(DEFAULT_SPEC(scenario.name)); setDirty(true); }}>start over in the builder</button> (the code stays in revision history).
              </div>
            )}
            {issues.length > 0 && (
              <div className="border-b border-red-300 bg-red-50 px-4 py-2 text-xs text-red-800 dark:bg-red-950 dark:text-red-200">
                {issues.map((m, k) => <div key={k}>{m}</div>)}
              </div>
            )}
            <div className="flex items-center gap-2 border-b border-slate-200 px-4 py-1.5 text-xs dark:border-slate-800">
              <span className="text-slate-500">Need a step you can't type? Record it on the live page.</span>
              <button disabled={readOnly} onClick={() => setRecording(true)} className="ml-auto rounded border border-slate-300 px-2 py-1 disabled:opacity-40 dark:border-slate-700">Record on live page…</button>
              <button disabled={!spec || spec.steps.length === 0} onClick={() => setDebugging(true)} title="Run the steps one at a time on the live page" className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40 dark:border-slate-700">Debug steps…</button>
              <select value={groupPick} disabled={readOnly || Object.keys(stepGroups).length === 0}
                onChange={(e) => {
                  const name = e.target.value;
                  setGroupPick('');
                  if (!name || !stepGroups[name]) return;
                  const copies = JSON.parse(JSON.stringify(stepGroups[name])) as Step[];
                  update((s) => ({ ...s, steps: [...s.steps, ...copies] }));
                }}
                className="rounded border border-slate-300 bg-transparent px-1 py-1 disabled:opacity-40 dark:border-slate-700 dark:bg-slate-900">
                <option value="">Insert group…</option>
                {Object.keys(stepGroups).map((g) => <option key={g} value={g}>{g}</option>)}
              </select>
              <button disabled={readOnly || !spec || spec.steps.length === 0}
                onClick={async () => {
                  const name = window.prompt('Name for this group of steps (copied into scenarios when inserted):')?.trim();
                  if (!name || !spec) return;
                  try {
                    await api(`/api/projects/${project.projectId}/step-groups`, { body: { name, steps: spec.steps } });
                    setStepGroups((g) => ({ ...g, [name]: spec.steps }));
                    setNotice(`Saved group "${name}".`);
                  } catch (e) {
                    onError(e instanceof ApiError ? (e.body?.message ?? e.message) : String(e));
                  }
                }}
                className="rounded border border-slate-300 px-2 py-1 disabled:opacity-40 dark:border-slate-700">Save steps as group…</button>
            </div>
            <div className="flex min-h-0 flex-1">
              <aside className="w-52 shrink-0 overflow-auto border-r border-slate-200 p-2 text-xs dark:border-slate-800">
                {groups.map((g) => (
                  <div key={g} className="mb-2">
                    <div className="mb-1 font-semibold uppercase text-slate-500">{g}</div>
                    {STEP_CATALOG.filter((c) => c.group === g).map((c) => (
                      <button key={c.type} disabled={readOnly} onClick={() => addStep(c.type)}
                        className="mb-0.5 block w-full rounded px-2 py-1 text-left hover:bg-slate-100 disabled:opacity-40 dark:hover:bg-slate-800">
                        + {c.label}
                      </button>
                    ))}
                  </div>
                ))}
              </aside>

              <section className="flex min-w-0 flex-1 flex-col">
                <div className="grid grid-cols-2 gap-2 border-b border-slate-200 p-2 text-xs dark:border-slate-800">
                  <label>Name
                    <input disabled={readOnly} value={spec?.name ?? scenario.name} onChange={(e) => update((s) => ({ ...s, name: e.target.value }))}
                      className="mt-0.5 w-full rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
                  </label>
                  <label>Tags (comma separated)
                    <input disabled={readOnly} value={(spec?.tags ?? []).join(', ')}
                      onChange={(e) => update((s) => ({ ...s, tags: e.target.value.split(',').map((t) => t.trim()).filter(Boolean) }))}
                      className="mt-0.5 w-full rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
                  </label>
                  <div className="col-span-2 flex items-center gap-3">
                    <span>Viewports:</span>
                    {Object.keys(project.viewports).map((v) => (
                      <label key={v} className="flex items-center gap-1">
                        <input type="checkbox" disabled={readOnly} checked={!!spec?.viewports.includes(v)}
                          onChange={(e) => update((s) => ({ ...s, viewports: e.target.checked ? [...s.viewports, v] : s.viewports.filter((x) => x !== v) }))} />{v}
                      </label>
                    ))}
                  </div>
                </div>

                <ol className="min-h-0 flex-1 overflow-auto p-2 text-sm">
                  {(spec?.steps ?? []).map((st, i) => (
                    <li key={i}
                      draggable={!readOnly}
                      onDragStart={() => { dragFrom.current = i; }}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={() => { if (dragFrom.current !== null) move(dragFrom.current, i); dragFrom.current = null; }}
                      onClick={() => setSelected(i)}
                      className={`mb-1 flex cursor-pointer items-center gap-2 rounded border px-2 py-1.5 ${selected === i ? 'border-blue-500 bg-blue-50 dark:bg-slate-800' : 'border-slate-200 dark:border-slate-800'}`}>
                      <span className="w-6 text-right text-xs text-slate-400">{i + 1}</span>
                      <span className="flex-1 truncate">{summary(st)}</span>
                      {!readOnly && (
                        <span className="flex gap-1 text-xs" onClick={(e) => e.stopPropagation()}>
                          <button title="Move up" onClick={() => move(i, i - 1)} className="px-1">↑</button>
                          <button title="Move down" onClick={() => move(i, i + 1)} className="px-1">↓</button>
                          <button title="Duplicate" onClick={() => duplicate(i)} className="px-1">⧉</button>
                          <button title="Delete" onClick={() => remove(i)} className="px-1 text-red-600">×</button>
                        </span>
                      )}
                    </li>
                  ))}
                  {spec && spec.steps.length === 0 && <li className="p-6 text-center text-slate-500">Add steps from the left. Drag to reorder.</li>}
                </ol>
                <div className="flex items-center justify-between border-t border-slate-200 px-3 py-2 text-xs dark:border-slate-800">
                  <span className="text-slate-500">Placeholders: {'{{baseUrl}}'}, {'{{env.NAME}}'} · Ctrl+S saves</span>
                  <button disabled={readOnly || !dirty} onClick={saveBuilder} className="rounded bg-blue-600 px-3 py-1.5 text-white disabled:opacity-40">Save revision</button>
                </div>
              </section>

              <aside className="flex w-96 shrink-0 flex-col overflow-auto border-l border-slate-200 p-3 text-xs dark:border-slate-800">
                {current ? (
                  <StepForm step={current} disabled={readOnly} profiles={profileNames}
                    onChange={(key, value) => setField(selected!, key, value)} />
                ) : (
                  <p className="text-slate-500">Select a step to edit its settings.</p>
                )}
              </aside>
            </div>
            <div className="h-56 shrink-0 border-t border-slate-200 dark:border-slate-800">
              <div className="px-3 py-1 text-xs text-slate-500">Generated code (read-only; this is the file that runs)</div>
              <div className="h-[calc(100%-1.5rem)]"><CodeEditor value={compiled} readOnly /></div>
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

function summary(st: Step): string {
  const cat = STEP_CATALOG.find((c) => c.type === st.type)!.label;
  switch (st.type) {
    case 'navigate': return `${cat}: ${st.url}`;
    case 'click': case 'hover': case 'assertVisible': case 'waitForSelector': return `${cat}: ${st.selector || '…'}`;
    case 'type': return `${cat}: ${st.selector} = "${st.text}"`;
    case 'press': return `${cat}: ${st.key}`;
    case 'capture': return `${cat}: ${st.key}${st.fullPage ? ' (full page)' : ''}`;
    case 'authenticate': return `${cat}: ${st.profile}`;
    case 'assertText': return `${cat}: ${st.selector} contains "${st.text}"`;
    default: return cat;
  }
}

function StepForm({ step, disabled, profiles, onChange }: {
  step: Step; disabled: boolean; profiles: string[]; onChange: (key: string, value: unknown) => void;
}) {
  const fields = FIELDS[step.type] ?? [];
  const get = (k: string) => (step as unknown as Record<string, unknown>)[k];
  const input = 'mt-0.5 w-full rounded border border-slate-300 bg-transparent px-2 py-1 mono dark:border-slate-700';
  return (
    <div className="space-y-3">
      <div className="font-semibold">{STEP_CATALOG.find((c) => c.type === step.type)!.label}</div>
      {fields.length === 0 && <p className="text-slate-500">No settings.</p>}
      {fields.map((f) => {
        const v = get(f.key);
        return (
          <label key={f.key} className="block">
            <span className="text-slate-600 dark:text-slate-300">{f.label}</span>
            {f.kind === 'text' && <input disabled={disabled} className={input} value={(v as string) ?? ''} onChange={(e) => onChange(f.key, e.target.value || (f.key === 'selector' && step.type === 'scroll' ? undefined : e.target.value))} />}
            {f.kind === 'number' && <input disabled={disabled} type="number" className={input} value={(v as number) ?? 0} onChange={(e) => onChange(f.key, Number(e.target.value))} />}
            {f.kind === 'textarea' && <textarea disabled={disabled} rows={4} className={input} value={(v as string) ?? ''} onChange={(e) => onChange(f.key, e.target.value)} />}
            {f.kind === 'list' && <textarea disabled={disabled} rows={4} className={input} value={((v as string[]) ?? []).join('\n')}
              onChange={(e) => onChange(f.key, e.target.value.split('\n').map((x) => x.trim()).filter(Boolean))} />}
            {f.kind === 'bool' && <input disabled={disabled} type="checkbox" className="mt-1" checked={!!v} onChange={(e) => onChange(f.key, e.target.checked)} />}
            {f.kind === 'profile' && (
              <>
                <select disabled={disabled} className={input} value={(v as string) ?? ''} onChange={(e) => onChange(f.key, e.target.value)}>
                  {!profiles.includes(String(v)) && <option value={String(v ?? '')}>{String(v ?? '')}</option>}
                  {profiles.map((p) => <option key={p} value={p}>{p}</option>)}
                </select>
                {profiles.length === 0 && <span className="text-amber-700 dark:text-amber-300">No sign-in profiles yet. Add one in the project.</span>}
              </>
            )}
            {f.hint && <span className="mt-0.5 block text-[11px] text-slate-500">{f.hint}</span>}
          </label>
        );
      })}
    </div>
  );
}
