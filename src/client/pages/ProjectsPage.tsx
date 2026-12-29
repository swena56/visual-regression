import { useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { plural } from '../lib/format';
import { useIsPhone, type Navigate } from '../lib/prefs';
import { NewProjectDialog } from '../projects/NewProjectDialog';
import { ProjectView } from '../projects/ProjectView';
import type { ProjectSummary } from '../projects/types';
import { Button, cx, EmptyState, Loading, Notice } from '../ui';

/** The list of projects next to the open one. On a phone, one or the other. */
export function ProjectsPage({ navigate, initialProjectId = null, initialScenarioId = null, tab = null, create = false }: {
  navigate: Navigate; initialProjectId?: string | null; initialScenarioId?: string | null; tab?: string | null;
  /** Open the form for a new project at once. */
  create?: boolean;
}) {
  const phone = useIsPhone();
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [archived, setArchived] = useState<ProjectSummary[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [creating, setCreating] = useState(create);
  const selected = initialProjectId ?? (phone ? null : projects?.[0]?.id ?? null);

  const load = () => api<ProjectSummary[]>('/api/projects').then(setProjects).catch((e) => setError(String(e.message)));
  const loadArchived = () => api<ProjectSummary[]>('/api/projects?archived=true').then(setArchived).catch((e) => setError(String(e.message)));
  useEffect(() => { void load(); void loadArchived(); }, []);

  const select = (id: string) => { setError(null); setNotice(null); navigate(`/projects?id=${id}`); };
  const importFile = async (file: File) => {
    setError(null);
    try {
      const created = await api<{ id: string }>('/api/projects/import', { body: JSON.parse(await file.text()) });
      await load();
      select(created.id);
    } catch (err) {
      setError(err instanceof ApiError ? (err.body?.message ?? err.message) : `This file could not be imported: ${(err as Error).message}`);
    }
  };

  const importButton = (
    <label className="ctl inline-flex h-8 cursor-pointer items-center rounded-md px-3 text-muted hover:bg-hover hover:text-fg focus-within:outline-2 focus-within:outline-info-dot" title="Import a .vr-project.json export">
      Import
      <input type="file" accept="application/json,.json" className="sr-only" onChange={(e) => {
        const file = e.target.files?.[0];
        e.target.value = '';
        if (file) void importFile(file);
      }} />
    </label>
  );
  const problem = (
    <>
      {error && <Notice tone="bad" onDismiss={() => setError(null)} className="mb-3">{error}</Notice>}
      {notice && <Notice tone="ok" role="status" onDismiss={() => setNotice(null)} className="mb-3">{notice}</Notice>}
    </>
  );
  const item = (p: ProjectSummary, meta: string) => (
    <li key={p.id}>
      <button onClick={() => select(p.id)} aria-current={selected === p.id || undefined} className={cx('ctl w-full rounded-md px-2.5 py-1.5 text-left', selected === p.id ? 'bg-selected' : 'hover:bg-hover')}>
        <span className="block truncate font-medium">{p.name}</span>
        <span className="block truncate text-sm text-muted">{meta}</span>
      </button>
    </li>
  );

  return (
    <div className="flex h-full">
      {(!phone || !selected) && (
        <section aria-label="Projects" className="flex w-full shrink-0 flex-col border-line bg-canvas md:w-52 md:border-r xl:w-60">
          <header className="flex items-center justify-between gap-1 py-2 pl-4 pr-2"><h2 className="font-semibold">Projects</h2><span className="flex">{importButton}</span></header>
          <div className="px-2 pb-2"><Button icon="plus" onClick={() => setCreating(true)} className="w-full">New project</Button></div>
          {phone && <div className="px-2">{problem}</div>}
          <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
            {!projects && !error && <Loading />}
            <ul className="space-y-0.5">{projects?.map((p) => item(p, `${plural(p.scenario_count, 'scenario')} · ${Object.keys(p.settings.environments).join(', ') || 'no environments'}`))}</ul>
            {projects?.length === 0 && <p className="px-2.5 py-2 text-sm text-muted">No projects yet.</p>}
            {archived.length > 0 && (
              <details className="mt-3">
                <summary className="px-2.5 py-1 text-sm text-muted">Archived ({archived.length})</summary>
                <ul className="mt-1">{archived.map((p) => (
                  <li key={p.id}><button onClick={() => select(p.id)} className={cx('ctl w-full truncate rounded-md px-2.5 py-1 text-left text-muted', selected === p.id ? 'bg-selected' : 'hover:bg-hover')}>{p.name}</button></li>
                ))}</ul>
              </details>
            )}
          </div>
        </section>
      )}
      {(!phone || selected) && (
        <section className="min-w-0 flex-1 overflow-auto p-4 md:p-6">
          {problem}
          {selected ? (
            <ProjectView key={selected} projectId={selected} navigate={navigate} tab={tab} onBack={phone ? () => navigate('/projects') : undefined} onError={setError}
              onArchived={(now) => { if (now) navigate('/projects'); void load(); void loadArchived(); }}
              onDeleted={async (message) => { await Promise.all([load(), loadArchived()]); setNotice(message); navigate('/projects'); }}
              openScenarioId={initialProjectId ? initialScenarioId : null} />
          ) : projects && (
            <EmptyState title="Create your first project" action={<Button variant="primary" icon="plus" onClick={() => setCreating(true)}>New project</Button>}>
              A project is one site or app: where it runs, which screen sizes to check, and which pages to capture.
            </EmptyState>
          )}
        </section>
      )}
      {creating && <NewProjectDialog onClose={() => { setCreating(false); if (create) navigate('/projects', { replace: true }); }} onCreated={async (id) => { setCreating(false); await load(); select(id); }} />}
    </div>
  );
}
