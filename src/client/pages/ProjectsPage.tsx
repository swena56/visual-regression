import { lazy, Suspense, useCallback, useEffect, useState, type FormEvent } from 'react';
import { confirmDialog } from '../components/Dialogs';
import { plural } from '../lib/format';
import { api, ApiError } from '../lib/api';
import type { ScenarioRef } from '../components/ScenarioStudio';
import { AddPages } from '../components/AddPages';

// The studio pulls in Monaco (large); load it only when a scenario is opened.
const ScenarioStudio = lazy(() => import('../components/ScenarioStudio').then((m) => ({ default: m.ScenarioStudio })));
import { AuthProfiles, type AuthProfileView } from '../components/AuthProfiles';
import { SecretVariables } from '../components/SecretVariables';

interface ProjectSummary { id: string; name: string; scenario_count: number; settings: Settings }
interface Settings {
  stepGroups?: Record<string, import('../../shared/steps').Step[]>;
  retentionDays?: number;
  defaultBranch: string; carryOverApprovals: boolean;
  environments: Record<string, { baseUrl: string }>;
  viewports: Record<string, { width: number; height: number }>;
  timezone: string; locale: string; frozenTime?: string; randomSeed?: number;
  comparison: { colorThreshold: number; maxMismatchPct: number; includeAntialiasing: boolean };
  stability: { frames: number; settleMs: number; maxAttempts: number; maxFramePairDiffPct: number };
  scriptTimeoutMs: number;
  env: Record<string, string>;
  secretEnv?: Record<string, string>;
  authProfiles: Record<string, AuthProfileView>;
}
type Scenario = ScenarioRef;
interface ProjectDetail { id: string; name: string; settings: Settings; scenarios: Scenario[]; archivedScenarios: Scenario[]; archived_at: string | null }

export function ProjectsPage({ navigate, initialProjectId = null, initialScenarioId = null }: {
  navigate: (to: string) => void; initialProjectId?: string | null; initialScenarioId?: string | null;
}) {
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [selected, setSelected] = useState<string | null>(initialProjectId);
  useEffect(() => { if (initialProjectId) setSelected(initialProjectId); }, [initialProjectId]);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [archived, setArchived] = useState<ProjectSummary[]>([]);

  const load = () => api<ProjectSummary[]>('/api/projects').then((p) => {
    setProjects(p);
    setSelected((cur) => cur ?? p[0]?.id ?? null);
  }).catch((e) => setError(String(e.message)));
  const loadArchived = () => api<ProjectSummary[]>('/api/projects?archived=true').then(setArchived).catch((e) => setError(String(e.message)));
  useEffect(() => { void load(); void loadArchived(); }, []);

  return (
    <div className="flex h-full">
      <section className="flex w-64 shrink-0 flex-col border-r border-slate-200 dark:border-slate-800">
        <header className="flex items-center justify-between border-b border-slate-200 px-3 py-2 dark:border-slate-800">
          <h2 className="font-semibold">Projects</h2>
          <div className="flex items-center gap-1">
            <label className="cursor-pointer rounded border border-slate-300 px-2 py-1 text-xs dark:border-slate-700" title="Import a .vr-project.json export">
              Import
              <input type="file" accept="application/json,.json" className="hidden" onChange={async (e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (!file) return;
                setError(null);
                try {
                  const created = await api<{ id: string }>('/api/projects/import', { body: JSON.parse(await file.text()) });
                  setSelected(created.id);
                  void load();
                } catch (err) {
                  setError(err instanceof ApiError ? (err.body?.message ?? err.message) : String(err));
                }
              }} />
            </label>
            <button onClick={() => setCreating((c) => !c)} className="rounded bg-blue-600 px-2 py-1 text-xs text-white">
              {creating ? 'Cancel' : 'New project'}
            </button>
          </div>
        </header>
        {creating && (
          <CreateProject onCreated={(id) => { setCreating(false); setSelected(id); void load(); }} onError={setError} />
        )}
        <ul className="flex-1 overflow-auto">
          {(projects ?? []).map((p) => (
            <li key={p.id}>
              <button
                onClick={() => { setSelected(p.id); setError(null); }}
                className={`w-full px-3 py-2 text-left ${selected === p.id ? 'bg-blue-50 dark:bg-slate-800' : 'hover:bg-slate-100 dark:hover:bg-slate-900'}`}
              >
                <div className="font-medium">{p.name}</div>
                <div className="text-xs text-muted">{plural(p.scenario_count, 'scenario')} · {Object.keys(p.settings.environments).join(', ') || 'no environments'}</div>
              </button>
            </li>
          ))}
          {projects?.length === 0 && <li className="p-3 text-muted">No projects yet.</li>}
        </ul>
        {archived.length > 0 && (
          <details className="border-t border-slate-200 px-3 py-2 text-xs dark:border-slate-800">
            <summary className="cursor-pointer text-muted">Archived ({archived.length})</summary>
            <ul className="mt-1 max-h-48 overflow-auto">
              {archived.map((p) => (
                <li key={p.id}><button onClick={() => { setSelected(p.id); setError(null); }} className={`w-full rounded px-1 py-1 text-left hover:underline ${selected === p.id ? 'font-semibold' : ''}`}>{p.name}</button></li>
              ))}
            </ul>
          </details>
        )}
      </section>
      <section className="min-w-0 flex-1 overflow-auto p-4">
        {error && <div className="mb-3 rounded border border-red-300 bg-red-50 p-2 text-red-800 dark:bg-red-950 dark:text-red-200">{error}</div>}
        {selected ? (
          <ProjectView key={selected} projectId={selected} navigate={navigate} onError={setError}
            onArchived={(archivedNow) => { if (archivedNow) setSelected(null); void load(); void loadArchived(); }}
            openScenarioId={selected === initialProjectId ? initialScenarioId : null} />
        ) : (
          <p className="text-muted">Create a project to get started. Each project has environments, viewports, comparison and stability defaults, and scenarios.</p>
        )}
      </section>
    </div>
  );
}

function CreateProject({ onCreated, onError }: { onCreated: (id: string) => void; onError: (m: string | null) => void }) {
  const [name, setName] = useState('');
  const [envs, setEnvs] = useState('dev=http://localhost:3000');
  const [steady, setSteady] = useState(true);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    onError(null);
    const lines = envs.split('\n').map((l) => l.trim()).filter(Boolean);
    const unnamed = lines.find((l) => !/^[^=:/]+=/.test(l));
    if (unnamed) { onError(`Give each environment a name, like dev=http://localhost:3000 (got "${unnamed}").`); return; }
    const environments = Object.fromEntries(lines.map((l) => {
      const [k, ...v] = l.split('=');
      return [k.trim(), { baseUrl: v.join('=').trim() }];
    }));
    try {
      const p = await api<{ id: string }>('/api/projects', {
        body: { name, settings: { environments, ...(steady ? { frozenTime: `${new Date().toISOString().slice(0, 10)}T12:00:00.000Z`, randomSeed: 42 } : {}) } },
      });
      onCreated(p.id);
    } catch (err) {
      onError((err as Error).message);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-2 border-b border-slate-200 p-3 dark:border-slate-800">
      <input required value={name} onChange={(e) => setName(e.target.value)} placeholder="Project name"
        className="w-full rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
      <label className="block text-xs text-muted">Environments (name=baseUrl, one per line)</label>
      <textarea value={envs} onChange={(e) => setEnvs(e.target.value)} rows={3}
        className="mono w-full rounded border border-slate-300 bg-transparent px-2 py-1 text-xs dark:border-slate-700" />
      <label className="flex items-start gap-2 text-xs">
        <input type="checkbox" className="mt-0.5" checked={steady} onChange={(e) => setSteady(e.target.checked)} />
        <span>Keep the clock and random values fixed
          <span className="block text-muted">Recommended. Pages that show the time or shuffle content otherwise differ on every run. You can change this later in the project settings.</span>
        </span>
      </label>
      <button className="rounded bg-blue-600 px-3 py-1 text-xs text-white">Create</button>
    </form>
  );
}

function ProjectView({ projectId, navigate, onError, onArchived, openScenarioId }: {
  projectId: string; navigate: (to: string) => void; onError: (m: string | null) => void; onArchived: (archived: boolean) => void; openScenarioId?: string | null;
}) {
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [editing, setEditing] = useState<Scenario | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  /** Null until the user opens or closes the form: an empty project shows it from the start. */
  const [pagesOpen, setPagesOpen] = useState<boolean | null>(null);
  const [env, setEnv] = useState('');
  const [viewports, setViewports] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api<ProjectDetail>(`/api/projects/${projectId}`).then((p) => {
    setProject(p);
    setEnv((cur) => cur || Object.keys(p.settings.environments)[0] || '');
    setViewports((cur) => (cur.length ? cur : Object.keys(p.settings.viewports)));
  }).catch((e) => onError(e.message)), [projectId, onError]);
  useEffect(() => { void load(); }, [load]);
  // A link such as #/projects?id=…&scenario=… (from the Review page) opens that scenario's studio once the project loads.
  useEffect(() => {
    if (!project || !openScenarioId) return;
    const s = project.scenarios.find((x) => x.id === openScenarioId);
    if (s) setEditing(s);
    // Not on every reload of the project: that would reopen a studio the user has closed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id, openScenarioId]);

  if (!project) return <p className="text-muted">Loading…</p>;

  const setProjectArchived = async (archived: boolean) => {
    if (archived && !(await confirmDialog({ title: `Archive "${project.name}"?`, message: 'It stops running, including on its schedules, and leaves the lists. Its runs, references and scripts are kept, and you can restore it here.', confirmLabel: 'Archive project' }))) return;
    onError(null);
    try {
      await api(`/api/projects/${projectId}/archived`, { method: 'PUT', body: { archived } });
      onArchived(archived);
      if (!archived) void load();
    } catch (err) { onError((err as Error).message); }
  };
  const setScenarioArchived = async (s: Scenario, archived: boolean) => {
    if (archived && !(await confirmDialog({ title: `Archive "${s.name}"?`, message: 'Runs no longer include it. Its captures, references and script are kept, and you can restore it below the list.', confirmLabel: 'Archive scenario' }))) return;
    onError(null);
    try {
      await api(`/api/scenarios/${s.id}/archived`, { method: 'PUT', body: { archived } });
      void load();
    } catch (err) { onError((err as Error).message); }
  };

  if (project.archived_at) {
    return (
      <div className="space-y-3">
        <h1 className="text-xl font-semibold">{project.name}</h1>
        <p className="text-muted">Archived {new Date(project.archived_at).toLocaleString()}. It does not run, and its history is kept.</p>
        <button onClick={() => setProjectArchived(false)} className="rounded bg-blue-600 px-3 py-1.5 text-white">Restore project</button>
      </div>
    );
  }
  const showPages = pagesOpen ?? project.scenarios.length === 0;

  const startRun = async (scenarioIds?: string[]) => {
    setBusy(true);
    onError(null);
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
        <div className="flex items-center gap-3">
          <h1 className="text-xl font-semibold">{project.name}</h1>
          <a href={`/api/projects/${projectId}/export`} className="text-xs text-link underline" title="Download settings, scripts and current references. Sign-in profiles and environment variable values are not included (variable names are).">Export</a>
          <button onClick={() => setProjectArchived(true)} className="text-xs text-muted underline">Archive</button>
        </div>
        <div className="mt-1 flex flex-wrap gap-2 text-xs text-muted">
          <span>Timezone {project.settings.timezone}</span>
          <span>· Locale {project.settings.locale}</span>
          <span>· Frozen time {project.settings.frozenTime ?? 'off'}</span>
          <span>· Random seed {project.settings.randomSeed ?? 'off'}</span>
          <span>· Mismatch allowance {project.settings.comparison.maxMismatchPct}%</span>
          <span>· Stability: {project.settings.stability.frames} frames, up to {project.settings.stability.maxAttempts} attempts</span>
        </div>
      </div>

      <ProjectSettingsPanel
        project={project}
        onSaved={load}
        onError={onError}
      />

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
                  {v} <span className="text-muted">{project.settings.viewports[v].width}×{project.settings.viewports[v].height}</span>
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
          <div className="flex gap-2">
            <button onClick={() => setShowAdd((s) => !s)} className="rounded border border-slate-300 px-2 py-1 text-xs dark:border-slate-700">
              {showAdd ? 'Close' : 'Add scenario'}
            </button>
            <button onClick={() => setPagesOpen(!showPages)} aria-expanded={showPages}
              className={`rounded px-2 py-1 text-xs ${showPages ? 'border border-slate-300 dark:border-slate-700' : 'bg-blue-600 text-white'}`}>
              {showPages ? 'Close pages' : 'Add pages'}
            </button>
          </div>
        </div>
        {showPages && <AddPages projectId={projectId} environments={project.settings.environments} viewports={Object.keys(project.settings.viewports)}
          profiles={Object.keys(project.settings.authProfiles ?? {})} onAdded={(runId) => navigate(`/runs?id=${runId}`)} />}
        {showAdd && <AddScenario projectId={projectId} viewportNames={Object.keys(project.settings.viewports)}
          onAdded={() => { setShowAdd(false); void load(); }} onError={onError} />}
        {project.scenarios.length === 0 && <p className="text-muted">No scenarios yet. Add pages above to capture them as they are, or add a scenario to click, type or sign in first.</p>}
        <table className="w-full text-left text-sm">
          <thead className="text-xs uppercase text-muted">
            <tr><th className="py-1">Name</th><th>Script</th><th>Tags</th><th>Viewports</th><th /></tr>
          </thead>
          <tbody>
            {project.scenarios.map((s) => (
              <tr key={s.id} className="border-t border-slate-200 dark:border-slate-800">
                <td className="py-2 font-medium">{s.name}</td>
                <td className="mono text-xs text-muted">{s.script_path}</td>
                <td className="text-xs">{s.tags.join(', ')}</td>
                <td className="text-xs">{s.viewports.join(', ')}</td>
                <td className="space-x-2 text-right">
                  <button onClick={() => setEditing(s)} className="text-xs text-link hover:underline">Open studio</button>
                  <button disabled={busy} onClick={() => startRun([s.id])} className="text-xs text-link hover:underline">Run</button>
                  <button onClick={() => setScenarioArchived(s, true)} className="text-xs text-muted hover:underline">Archive</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {project.archivedScenarios.length > 0 && (
          <details className="mt-2 text-xs">
            <summary className="cursor-pointer text-muted">Archived scenarios ({project.archivedScenarios.length})</summary>
            <ul className="mt-1 space-y-1">
              {project.archivedScenarios.map((s) => (
                <li key={s.id} className="flex gap-3"><span>{s.name}</span><button onClick={() => setScenarioArchived(s, false)} className="text-link hover:underline">Restore<span className="sr-only"> {s.name}</span></button></li>
              ))}
            </ul>
          </details>
        )}
      </section>
      <SecretVariables projectId={projectId} names={Object.keys(project.settings.secretEnv ?? {}).sort()} onChanged={load} onError={onError} />
      <AuthProfiles projectId={projectId} profiles={project.settings.authProfiles ?? {}} onChanged={load} onError={onError} />
      {editing && (
        <Suspense fallback={null}><ScenarioStudio
          scenario={editing}
          project={{ projectId: project.id, environments: project.settings.environments, viewports: project.settings.viewports, authProfiles: project.settings.authProfiles ?? {}, env: project.settings.env ?? {}, stepGroups: project.settings.stepGroups ?? {} }}
          onClose={() => { setEditing(null); if (openScenarioId) navigate(`/projects?id=${projectId}`); }}
          onChanged={load}
          onError={onError}
        /></Suspense>
      )}
    </div>
  );
}

function AddScenario({ projectId, viewportNames, onAdded, onError }: {
  projectId: string; viewportNames: string[]; onAdded: () => void; onError: (m: string | null) => void;
}) {
  const [name, setName] = useState('');
  const [scriptPath, setScriptPath] = useState('');
  const [tags, setTags] = useState('');
  const [vps, setVps] = useState<string[]>(['desktop']);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    onError(null);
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

/** Environments, what makes runs repeatable, retention and step groups. Other settings still live in the API until they earn a form. */
function ProjectSettingsPanel({ project, onSaved, onError }: { project: ProjectDetail; onSaved: () => void; onError: (m: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const [envs, setEnvs] = useState<{ name: string; baseUrl: string }[]>([]);
  const [retention, setRetention] = useState<string>('');
  /** Frozen time as a datetime-local value, read as UTC. Blank means the real clock. */
  const [frozen, setFrozen] = useState('');
  const [seed, setSeed] = useState('');
  const [mismatch, setMismatch] = useState('0');
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [carryOver, setCarryOver] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setEnvs(Object.entries(project.settings.environments).map(([name, e]) => ({ name, baseUrl: e.baseUrl })));
    setRetention(project.settings.retentionDays ? String(project.settings.retentionDays) : '');
    setFrozen(project.settings.frozenTime ? new Date(project.settings.frozenTime).toISOString().slice(0, 16) : '');
    setSeed(project.settings.randomSeed === undefined ? '' : String(project.settings.randomSeed));
    setMismatch(String(project.settings.comparison.maxMismatchPct));
    setDefaultBranch(project.settings.defaultBranch);
    setCarryOver(project.settings.carryOverApprovals);
  }, [project.id, project.settings]);

  const save = async () => {
    setBusy(true);
    onError(null);
    try {
      const environments: Record<string, { baseUrl: string }> = {};
      for (const e of envs) {
        if (!e.name.trim()) continue;
        if (environments[e.name.trim()]) throw new Error(`environment "${e.name}" appears twice`);
        environments[e.name.trim()] = { baseUrl: e.baseUrl.trim() };
      }
      const days = retention.trim() === '' ? undefined : Number(retention);
      if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new Error('retention must be a whole number of days, 1 to 3650');
      const seedValue = seed.trim() === '' ? undefined : Number(seed);
      if (seedValue !== undefined && !Number.isSafeInteger(seedValue)) throw new Error('random seed must be a whole number, or blank for real randomness');
      const allowance = Number(mismatch);
      if (mismatch.trim() === '' || !(allowance >= 0 && allowance <= 100)) throw new Error('allowed difference must be a percentage from 0 to 100');
      const stored = project.settings.frozenTime;
      // The field holds minutes only: keep the stored value, seconds included, unless it was changed.
      const frozenTime = !frozen ? undefined : stored && new Date(stored).toISOString().slice(0, 16) === frozen ? stored : `${frozen}:00.000Z`;
      // Sign-in profiles and step groups are managed by their own routes; the server keeps the stored ones.
      const { stepGroups: _g, retentionDays: _r, authProfiles: _a, frozenTime: _f, randomSeed: _s, ...rest } = project.settings as Settings & { authProfiles?: unknown };
      await api(`/api/projects/${project.id}/settings`, {
        method: 'PUT',
        body: {
          ...rest, environments, comparison: { ...rest.comparison, maxMismatchPct: allowance },
          defaultBranch: defaultBranch.trim() || 'main', carryOverApprovals: carryOver,
          ...(frozenTime ? { frozenTime } : {}), ...(seedValue !== undefined ? { randomSeed: seedValue } : {}),
          ...(days !== undefined ? { retentionDays: days } : {}),
        },
      });
      onSaved();
    } catch (err) {
      onError(err instanceof ApiError ? (err.body?.message ?? err.message) : (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const deleteGroup = async (name: string) => {
    if (!(await confirmDialog({ title: `Delete the step group "${name}"?`, message: 'Scenarios that already use its steps keep their copies.', confirmLabel: 'Delete group', danger: true }))) return;
    try { await api(`/api/projects/${project.id}/step-groups/${encodeURIComponent(name)}`, { method: 'DELETE' }); onSaved(); } catch (err) { onError(String(err)); }
  };

  const groups = Object.entries(project.settings.stepGroups ?? {});
  return (
    <section className="rounded-lg border border-slate-200 p-3 dark:border-slate-800">
      <button onClick={() => setOpen((o) => !o)} className="font-semibold">{open ? '▾' : '▸'} Project settings</button>
      {open && (
        <div className="mt-3 space-y-4 text-sm">
          <div>
            <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Environments</div>
            {envs.map((e, i) => (
              <div key={i} className="mb-1 flex gap-2">
                <input value={e.name} onChange={(ev) => setEnvs(envs.map((x, j) => (j === i ? { ...x, name: ev.target.value } : x)))} placeholder="staging"
                  className="w-32 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
                <input value={e.baseUrl} onChange={(ev) => setEnvs(envs.map((x, j) => (j === i ? { ...x, baseUrl: ev.target.value } : x)))} placeholder="https://staging.example.com"
                  className="min-w-0 flex-1 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
                <button onClick={() => setEnvs(envs.filter((_, j) => j !== i))} className="text-xs text-red-600">remove</button>
              </div>
            ))}
            <button onClick={() => setEnvs([...envs, { name: '', baseUrl: '' }])} className="text-xs text-link underline">add environment</button>
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Repeatable runs</div>
            <div className="flex flex-wrap items-end gap-4 text-xs">
              <label>Fixed date and time (UTC)
                <input type="datetime-local" name="frozenTime" value={frozen} onChange={(e) => setFrozen(e.target.value)}
                  className="mt-1 block rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
              </label>
              <label>Random seed
                <input name="randomSeed" value={seed} onChange={(e) => setSeed(e.target.value)} inputMode="numeric" placeholder="off"
                  className="mt-1 block w-28 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
              </label>
              <label>Allowed difference (%)
                <input name="maxMismatchPct" value={mismatch} onChange={(e) => setMismatch(e.target.value)} inputMode="decimal"
                  className="mt-1 block w-28 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
              </label>
            </div>
            <p className="mt-1 text-xs text-muted">Fixed values make a page look the same on every run. Leave the date or seed blank to use the real clock or real randomness, for example if sign-in depends on the current time. Changing the date or seed can change how pages look, so existing references may need approving again.</p>
          </div>
          <div className="text-xs">
            <div className="mb-1 font-semibold uppercase tracking-wide text-muted">Git branches</div>
            <label>Default branch
              <input name="defaultBranch" value={defaultBranch} onChange={(e) => setDefaultBranch(e.target.value)}
                className="mono mt-1 block w-48 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
            </label>
            <p className="mt-1 text-muted">Runs of other branches keep their own references, so approving a change there does not affect anyone else.</p>
            <label className="mt-2 flex items-start gap-2">
              <input type="checkbox" name="carryOverApprovals" className="mt-0.5" checked={carryOver} onChange={(e) => setCarryOver(e.target.checked)} />
              <span>Carry approvals over after a merge
                <span className="block text-muted">When the default branch shows exactly the image someone approved on a branch in the last 90 days, accept it without asking again. When off, each change is approved once more after the merge.</span>
              </span>
            </label>
          </div>
          <label className="block">
            <span className="text-xs font-semibold uppercase tracking-wide text-muted">Keep finished runs for (days)</span>
            <input value={retention} onChange={(e) => setRetention(e.target.value)} placeholder="unset: keep everything"
              className="ml-2 w-40 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
          </label>
          <div className="flex justify-end">
            <button disabled={busy} onClick={save} className="rounded bg-blue-600 px-3 py-1.5 text-white disabled:opacity-40">Save settings</button>
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Step groups</div>
            {groups.length === 0 && <p className="text-xs text-muted">None. Save steps as a group from the scenario builder.</p>}
            <ul className="space-y-1">
              {groups.map(([name, steps]) => (
                <li key={name} className="flex items-center gap-2">
                  <span className="flex-1">{name} <span className="text-xs text-muted">({steps.length} step{steps.length === 1 ? '' : 's'})</span></span>
                  <button onClick={() => deleteGroup(name)} className="text-xs text-red-600">delete</button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}
