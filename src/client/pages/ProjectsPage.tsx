import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';

interface ProjectSummary { id: string; name: string; scenario_count: number; settings: Settings }
interface Settings {
  environments: Record<string, { baseUrl: string }>;
  viewports: Record<string, { width: number; height: number }>;
  timezone: string; locale: string; frozenTime?: string; randomSeed?: number;
  comparison: { colorThreshold: number; maxMismatchPct: number; includeAntialiasing: boolean };
  stability: { frames: number; settleMs: number; maxAttempts: number; maxFramePairDiffPct: number };
  scriptTimeoutMs: number;
}
interface Scenario { id: string; name: string; script_path: string; tags: string[]; viewports: string[] }
interface ProjectDetail { id: string; name: string; settings: Settings; scenarios: Scenario[] }

export function ProjectsPage({ navigate }: { navigate: (to: string) => void }) {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = () => api<ProjectSummary[]>('/api/projects').then((p) => {
    setProjects(p);
    setSelected((cur) => cur ?? p[0]?.id ?? null);
  }).catch((e) => setError(String(e.message)));
  useEffect(() => { load(); }, []);

  return (
    <div className="flex h-full">
      <section className="flex w-64 shrink-0 flex-col border-r border-slate-200 dark:border-slate-800">
        <header className="flex items-center justify-between border-b border-slate-200 px-3 py-2 dark:border-slate-800">
          <h2 className="font-semibold">Projects</h2>
          <button onClick={() => setCreating((c) => !c)} className="rounded bg-blue-600 px-2 py-1 text-xs text-white">
            {creating ? 'Cancel' : 'New project'}
          </button>
        </header>
        {creating && (
          <CreateProject onCreated={(id) => { setCreating(false); setSelected(id); load(); }} onError={setError} />
        )}
        <ul className="flex-1 overflow-auto">
          {(projects ?? []).map((p) => (
            <li key={p.id}>
              <button
                onClick={() => setSelected(p.id)}
                className={`w-full px-3 py-2 text-left ${selected === p.id ? 'bg-blue-50 dark:bg-slate-800' : 'hover:bg-slate-100 dark:hover:bg-slate-900'}`}
              >
                <div className="font-medium">{p.name}</div>
                <div className="text-xs text-slate-500">{p.scenario_count} scenario(s) · {Object.keys(p.settings.environments).join(', ') || 'no environments'}</div>
              </button>
            </li>
          ))}
          {projects?.length === 0 && <li className="p-3 text-slate-500">No projects yet.</li>}
        </ul>
      </section>
      <section className="min-w-0 flex-1 overflow-auto p-4">
        {error && <div className="mb-3 rounded border border-red-300 bg-red-50 p-2 text-red-800 dark:bg-red-950 dark:text-red-200">{error}</div>}
        {selected ? (
          <ProjectView key={selected} projectId={selected} navigate={navigate} onError={setError} />
        ) : (
          <p className="text-slate-500">Create a project to get started. Each project has environments, viewports, comparison and stability defaults, and scenarios.</p>
        )}
      </section>
    </div>
  );
}

function CreateProject({ onCreated, onError }: { onCreated: (id: string) => void; onError: (m: string) => void }) {
  const [name, setName] = useState('');
  const [envs, setEnvs] = useState('dev=http://localhost:3000');
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const environments = Object.fromEntries(envs.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
      const [k, ...v] = l.split('=');
      return [k.trim(), { baseUrl: v.join('=').trim() }];
    }));
    try {
      const p = await api<{ id: string }>('/api/projects', { body: { name, settings: { environments } } });
      onCreated(p.id);
    } catch (err) {
      onError((err as Error).message);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-2 border-b border-slate-200 p-3 dark:border-slate-800">
      <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="Project name"
        className="w-full rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
      <label className="block text-xs text-slate-500">Environments (name=baseUrl, one per line)</label>
      <textarea value={envs} onChange={(e) => setEnvs(e.target.value)} rows={3}
        className="mono w-full rounded border border-slate-300 bg-transparent px-2 py-1 text-xs dark:border-slate-700" />
      <button className="rounded bg-blue-600 px-3 py-1 text-xs text-white">Create</button>
    </form>
  );
}

function ProjectView({ projectId, navigate, onError }: { projectId: string; navigate: (to: string) => void; onError: (m: string) => void }) {
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [editing, setEditing] = useState<Scenario | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [env, setEnv] = useState('');
  const [viewports, setViewports] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const load = () => api<ProjectDetail>(`/api/projects/${projectId}`).then((p) => {
    setProject(p);
    setEnv((cur) => cur || Object.keys(p.settings.environments)[0] || '');
    setViewports((cur) => (cur.length ? cur : Object.keys(p.settings.viewports)));
  }).catch((e) => onError(e.message));
  useEffect(() => { load(); }, [projectId]);

  if (!project) return <p className="text-slate-500">Loading…</p>;

  const startRun = async (scenarioIds?: string[]) => {
    setBusy(true);
    try {
      const r = await api<{ id: string; items: number }>(`/api/projects/${projectId}/runs`, {
        body: { environment: env, viewports, scenarioIds, priority: 0 },
      });
      navigate(`/runs?id=${r.id}`);
    } catch (err) {
      onError(err instanceof ApiError ? (err.body?.message ?? err.message) : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-semibold">{project.name}</h1>
        <div className="mt-1 flex flex-wrap gap-2 text-xs text-slate-500">
          <span>Timezone {project.settings.timezone}</span>
          <span>· Locale {project.settings.locale}</span>
          <span>· Frozen time {project.settings.frozenTime ?? 'off'}</span>
          <span>· Random seed {project.settings.randomSeed ?? 'off'}</span>
          <span>· Mismatch allowance {project.settings.comparison.maxMismatchPct}%</span>
          <span>· Stability: {project.settings.stability.frames} frames, up to {project.settings.stability.maxAttempts} attempts</span>
        </div>
      </div>

      <section className="rounded-lg border border-slate-200 p-3 dark:border-slate-800">
        <h2 className="mb-2 font-semibold">Start a run</h2>
        <div className="flex flex-wrap items-end gap-3">
          <label className="text-xs">Environment
            <select value={env} onChange={(e) => setEnv(e.target.value)} className="mt-1 block rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700">
              {Object.entries(project.settings.environments).map(([k, v]) => (
                <option key={k} value={k} className="dark:bg-slate-900">{k} ({v.baseUrl})</option>
              ))}
            </select>
          </label>
          <fieldset className="text-xs">
            <legend className="mb-1">Viewports</legend>
            <div className="flex gap-3">
              {Object.keys(project.settings.viewports).map((v) => (
                <label key={v} className="flex items-center gap-1">
                  <input type="checkbox" checked={viewports.includes(v)}
                    onChange={(e) => setViewports((cur) => e.target.checked ? [...cur, v] : cur.filter((x) => x !== v))} />
                  {v} <span className="text-slate-400">{project.settings.viewports[v].width}×{project.settings.viewports[v].height}</span>
                </label>
              ))}
            </div>
          </fieldset>
          <button disabled={busy || !env || !viewports.length || !project.scenarios.length} onClick={() => startRun()}
            className="rounded bg-blue-600 px-3 py-1.5 text-white disabled:opacity-40">Run all scenarios</button>
        </div>
      </section>

      <section>
        <div className="mb-2 flex items-center justify-between">
          <h2 className="font-semibold">Scenarios</h2>
          <button onClick={() => setShowAdd((s) => !s)} className="rounded border border-slate-300 px-2 py-1 text-xs dark:border-slate-700">
            {showAdd ? 'Close' : 'Add scenario'}
          </button>
        </div>
        {showAdd && <AddScenario projectId={projectId} viewportNames={Object.keys(project.settings.viewports)}
          onAdded={() => { setShowAdd(false); load(); }} onError={onError} />}
        {project.scenarios.length === 0 && <p className="text-slate-500">No scenarios. Add one; a script template is created for you.</p>}
        <table className="w-full text-left text-sm">
          <thead className="text-xs uppercase text-slate-500">
            <tr><th className="py-1">Name</th><th>Script</th><th>Tags</th><th>Viewports</th><th /></tr>
          </thead>
          <tbody>
            {project.scenarios.map((s) => (
              <tr key={s.id} className="border-t border-slate-200 dark:border-slate-800">
                <td className="py-2 font-medium">{s.name}</td>
                <td className="mono text-xs text-slate-500">{s.script_path}</td>
                <td className="text-xs">{s.tags.join(', ')}</td>
                <td className="text-xs">{s.viewports.join(', ')}</td>
                <td className="space-x-2 text-right">
                  <button onClick={() => setEditing(s)} className="text-xs text-blue-600 hover:underline">Edit script</button>
                  <button disabled={busy} onClick={() => startRun([s.id])} className="text-xs text-blue-600 hover:underline">Run</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {editing && <ScriptEditor scenario={editing} onClose={() => setEditing(null)} onError={onError} />}
    </div>
  );
}

function AddScenario({ projectId, viewportNames, onAdded, onError }: {
  projectId: string; viewportNames: string[]; onAdded: () => void; onError: (m: string) => void;
}) {
  const [name, setName] = useState('');
  const [scriptPath, setScriptPath] = useState('');
  const [tags, setTags] = useState('');
  const [vps, setVps] = useState<string[]>(['desktop']);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const path = scriptPath || `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'scenario'}.mjs`;
    try {
      await api(`/api/projects/${projectId}/scenarios`, {
        body: { name, scriptPath: path, tags: tags.split(',').map((t) => t.trim()).filter(Boolean), viewports: vps, createTemplate: true },
      });
      onAdded();
    } catch (err) {
      onError((err as Error).message);
    }
  };
  return (
    <form onSubmit={submit} className="mb-3 grid grid-cols-2 gap-2 rounded-lg border border-slate-200 p-3 text-xs dark:border-slate-800">
      <input required placeholder="Scenario name" value={name} onChange={(e) => setName(e.target.value)}
        className="rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
      <input placeholder="Script file (blank = derived from name)" value={scriptPath} onChange={(e) => setScriptPath(e.target.value)}
        className="mono rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
      <input placeholder="Tags, comma separated" value={tags} onChange={(e) => setTags(e.target.value)}
        className="rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
      <div className="flex items-center gap-3">
        {viewportNames.map((v) => (
          <label key={v} className="flex items-center gap-1">
            <input type="checkbox" checked={vps.includes(v)} onChange={(e) => setVps((cur) => e.target.checked ? [...cur, v] : cur.filter((x) => x !== v))} />{v}
          </label>
        ))}
      </div>
      <button className="col-span-2 justify-self-start rounded bg-blue-600 px-3 py-1 text-white">Create scenario and template script</button>
    </form>
  );
}

function ScriptEditor({ scenario, onClose, onError }: { scenario: Scenario; onClose: () => void; onError: (m: string) => void }) {
  const [content, setContent] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  useEffect(() => {
    api<{ content: string }>(`/api/scenarios/${scenario.id}/script`).then((r) => setContent(r.content)).catch((e) => onError(e.message));
  }, [scenario.id]);

  // Unsaved-change protection on close and tab exit.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty) e.preventDefault(); };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const close = () => {
    if (dirty && !window.confirm('Discard unsaved script changes?')) return;
    onClose();
  };
  const save = async () => {
    try {
      await api(`/api/scenarios/${scenario.id}/script`, { method: 'PUT', body: { content } });
      setDirty(false);
      setSaved(new Date().toLocaleTimeString());
    } catch (err) {
      onError((err as Error).message);
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-6">
      <div className="flex h-full max-h-[90vh] w-full max-w-4xl flex-col rounded-lg bg-white shadow-xl dark:bg-slate-900">
        <header className="flex items-center justify-between border-b border-slate-200 px-4 py-2 dark:border-slate-800">
          <div>
            <div className="font-semibold">{scenario.name}</div>
            <div className="mono text-xs text-slate-500">{scenario.script_path} {dirty ? '· unsaved changes' : saved ? `· saved ${saved}` : ''}</div>
          </div>
          <div className="space-x-2">
            <button onClick={save} disabled={!dirty || content === null} className="rounded bg-blue-600 px-3 py-1 text-white disabled:opacity-40">Save</button>
            <button onClick={close} className="rounded border border-slate-300 px-3 py-1 dark:border-slate-700">Close</button>
          </div>
        </header>
        {content === null ? (
          <p className="p-4 text-slate-500">Loading script…</p>
        ) : (
          <textarea
            spellCheck={false}
            value={content}
            onChange={(e) => { setContent(e.target.value); setDirty(true); }}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); if (dirty) save(); }
              if (e.key === 'Tab') {
                e.preventDefault();
                const t = e.currentTarget; const s = t.selectionStart;
                const v = t.value.slice(0, s) + '  ' + t.value.slice(t.selectionEnd);
                setContent(v); setDirty(true);
                requestAnimationFrame(() => { t.selectionStart = t.selectionEnd = s + 2; });
              }
            }}
            className="mono min-h-0 flex-1 resize-none bg-slate-50 p-3 text-xs outline-none dark:bg-slate-950"
          />
        )}
        <p className="border-t border-slate-200 px-4 py-1.5 text-[11px] text-slate-500 dark:border-slate-800">
          Ctrl+S saves. Scripts run in their own browser process; Monaco editor with autocomplete arrives in Phase 2.
        </p>
      </div>
    </div>
  );
}
