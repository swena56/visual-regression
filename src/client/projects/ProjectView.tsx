import { lazy, Suspense, useCallback, useEffect, useState } from 'react';
import { AddPages } from '../components/AddPages';
import { AuthProfiles } from '../components/AuthProfiles';
import { confirmDialog, promptDialog } from '../components/Dialogs';
import type { ScenarioRef } from '../studio/model';
import { SecretVariables } from '../components/SecretVariables';
import { api, ApiError } from '../lib/api';
import { plural } from '../lib/format';
import { useTitle, type Navigate } from '../lib/prefs';
import { Button, Cell, Check, EmptyState, Field, Input, Loading, Menu, Notice, PageHeader, Popover, Row, Select, StatusBadge, Table, TabPanel, Tabs } from '../ui';
import { NewScenarioDialog } from './NewScenarioDialog';
import { AfterDeployDialog } from './AfterDeployDialog';
import { StartWithDialog } from './StartWithDialog';
import { TableDialog } from './TableDialog';
import { ProjectInsights } from './ProjectInsights';
import { SetupChecklist } from './SetupChecklist';
import { ProjectSettings } from './ProjectSettings';
import { screenTraits, type ProjectDetail } from './types';
import { useLastResults } from './lastResults';

// The studio is large; load it only when a scenario is opened.
const ScenarioStudio = lazy(() => import('../studio/ScenarioStudio').then((m) => ({ default: m.ScenarioStudio })));

const TABS = [{ id: 'scenarios', label: 'Scenarios' }, { id: 'insights', label: 'Insights' }, { id: 'access', label: 'Sign-in & secrets' }, { id: 'settings', label: 'Settings' }] as const;
type Tab = (typeof TABS)[number]['id'];

/** One project: its scenarios and how to run them, what they need to sign in, and its settings. */
export function ProjectView({ projectId, navigate, tab: wanted, onBack, onError, onArchived, onDeleted, openScenarioId }: {
  projectId: string; navigate: Navigate; tab: string | null; onBack?: () => void;
  onError: (m: string | null) => void; onArchived: (archived: boolean) => void;
  onDeleted: (message: string) => void; openScenarioId?: string | null;
}) {
  const tab: Tab = TABS.find((t) => t.id === wanted)?.id ?? 'scenarios';
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const results = useLastResults(projectId);
  const [editing, setEditing] = useState<ScenarioRef | null>(null);
  const [starting, setStarting] = useState<ScenarioRef | null>(null);
  const [tabling, setTabling] = useState<ScenarioRef | null>(null);
  const [adding, setAdding] = useState(false);
  const [deploying, setDeploying] = useState(false);
  /** Null until the user opens or closes the form: an empty project shows it from the start. */
  const [pagesOpen, setPagesOpen] = useState<boolean | null>(null);
  const [env, setEnv] = useState('');
  // The one chosen last, so that nobody runs against the wrong site after coming back.
  const envKey = `vr.env.${projectId}`;
  const [viewports, setViewports] = useState<string[]>([]);
  const [preview, setPreview] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(() => api<ProjectDetail>(`/api/projects/${projectId}`).then((p) => {
    setProject(p);
    const names = Object.keys(p.settings.environments);
    setEnv((cur) => [cur, localStorage.getItem(envKey) ?? ''].find((n) => names.includes(n)) ?? names[0] ?? '');
    setViewports((cur) => (cur.length ? cur : Object.keys(p.settings.viewports)));
  }).catch((e) => onError(e.message)), [projectId, envKey, onError]);
  useEffect(() => { void load(); }, [load]);
  // A link such as #/projects?id=…&scenario=… (from the Review page) opens that scenario's studio once the project loads.
  useEffect(() => {
    if (!project || !openScenarioId) return;
    const s = project.scenarios.find((x) => x.id === openScenarioId);
    if (s) setEditing(s);
    // Not on every reload of the project: that would reopen a studio the user has closed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id, openScenarioId]);

  useTitle(1, project?.name);

  if (!project) return <Loading what="the project" />;

  const setProjectArchived = async (archived: boolean) => {
    if (archived && !(await confirmDialog({ title: `Archive "${project.name}"?`, message: 'It stops running, including on its schedules, and leaves the lists. Its runs, references and scripts are kept, and you can restore it here.', confirmLabel: 'Archive project' }))) return;
    onError(null);
    try {
      await api(`/api/projects/${projectId}/archived`, { method: 'PUT', body: { archived } });
      onArchived(archived);
      if (!archived) void load();
    } catch (err) { onError((err as Error).message); }
  };
  const deleteProject = async () => {
    const all = project.scenarios.length + project.archivedScenarios.length;
    const typed = await promptDialog({
      title: `Delete "${project.name}"?`, danger: true, confirmLabel: 'Delete project', match: project.name,
      message: `This cannot be undone. ${all ? `Its ${plural(all, 'scenario')}, runs, references and their history are deleted.` : 'Its runs and settings are deleted.'} Archive it instead to keep them.`,
      label: `Type ${project.name} to confirm`,
    });
    if (typed === null) return;
    onError(null);
    try {
      const r = await api<{ keptScripts: string[] }>(`/api/projects/${projectId}`, { method: 'DELETE', body: { name: project.name } });
      onDeleted(`Deleted "${project.name}".${r.keptScripts.length ? ` These script files were kept, because they are hand-written or used elsewhere: ${r.keptScripts.join(', ')}.` : ''}`);
    } catch (err) { onError((err as Error).message); }
  };
  const setScenarioArchived = async (s: ScenarioRef, archived: boolean) => {
    if (archived && !(await confirmDialog({ title: `Archive "${s.name}"?`, message: 'Runs no longer include it. Its captures, references and script are kept, and you can restore it below the list.', confirmLabel: 'Archive scenario' }))) return;
    onError(null);
    try {
      await api(`/api/scenarios/${s.id}/archived`, { method: 'PUT', body: { archived } });
      void load();
    } catch (err) { onError((err as Error).message); }
  };

  const deleteScenario = async (s: ScenarioRef) => {
    const typed = await promptDialog({
      title: `Delete "${s.name}"?`, danger: true, confirmLabel: 'Delete scenario', match: s.name,
      message: 'This cannot be undone. Its captures, references and their history are deleted, also from past runs. Archive it instead to keep them.',
      label: `Type ${s.name} to confirm`,
    });
    if (typed === null) return;
    onError(null);
    try {
      const r = await api<{ keptScripts: string[] }>(`/api/scenarios/${s.id}`, { method: 'DELETE', body: { name: s.name } });
      setNotice(`Deleted "${s.name}".${r.keptScripts.length ? ` Its script ${r.keptScripts[0]} was kept, because it is hand-written or used elsewhere.` : ''}`);
      void load();
    } catch (err) { onError((err as Error).message); }
  };

  if (project.archived_at) {
    return (
      <PageHeader title={project.name} meta={`Archived ${new Date(project.archived_at).toLocaleString()}. It does not run, and its history is kept.`}
        actions={<><Button variant="danger-quiet" onClick={() => void deleteProject()}>Delete project</Button><Button variant="primary" onClick={() => setProjectArchived(false)}>Restore project</Button></>} />
    );
  }
  const showPages = pagesOpen ?? project.scenarios.length === 0;

  const startRun = async (scenarioIds?: string[], tag?: string) => {
    setBusy(true);
    onError(null);
    try {
      const r = await api<{ id: string; items: number }>(`/api/projects/${projectId}/runs`, {
        body: { environment: env, viewports, scenarioIds, ...(tag ? { tags: [tag] } : {}), priority: 0, ...(preview.trim() ? { baseUrl: preview.trim() } : {}) },
      });
      navigate(`/runs?id=${r.id}`);
    } catch (err) {
      onError(err instanceof ApiError ? (err.body?.message ?? err.message) : String(err));
    } finally {
      setBusy(false);
    }
  };

  const allViewports = Object.keys(project.settings.viewports);
  const environments = Object.entries(project.settings.environments);
  const empty = project.scenarios.length === 0;
  // A start script prepares the page; captures belong to scenarios.
  const startGroups = Object.entries(project.settings.stepGroups ?? {}).filter(([, steps]) => !steps.some((s) => s.type === 'capture')).map(([name]) => name);

  return (
    <div className="space-y-4">
      {onBack && <Button size="sm" variant="ghost" icon="chevronLeft" onClick={onBack} className="-ml-2">Projects</Button>}
      <PageHeader title={project.name} actions={(
        <>
          {!empty && (
            <>
              <Select aria-label="Environment" value={env} onChange={(e) => { setEnv(e.target.value); localStorage.setItem(envKey, e.target.value); }} className="max-w-56 md:max-w-40 lg:max-w-56">
                {environments.map(([k, v]) => <option key={k} value={k}>{k} ({v.baseUrl.replace(/^https?:\/\//, '')})</option>)}
              </Select>
              <Popover label="Viewports" panel={() => (
                <div className="space-y-2 p-3">
                  {allViewports.map((v) => (
                    <Check key={v} checked={viewports.includes(v)} onChange={(e) => setViewports((cur) => (e.target.checked ? [...cur, v] : cur.filter((x) => x !== v)))}
                      label={<>{v} <span className="text-muted">{[`${project.settings.viewports[v].width}×${project.settings.viewports[v].height}`, screenTraits(project.settings.viewports[v])].filter(Boolean).join(' · ')}</span></>} />
                  ))}
                </div>
              )}>{viewports.length === allViewports.length ? 'All viewports' : viewports.length ? viewports.join(', ') : 'No viewport'}</Popover>
              {project.settings.previewHosts.length > 0 && (
                <Popover label="Preview address" panel={() => (
                  <div className="w-80 max-w-full p-3"><Field label="Test this address instead" hint={`On ${project.settings.previewHosts.join(', ')}. Blank for the environment's own.`}>
                    <Input name="previewAddress" value={preview} onChange={(e) => setPreview(e.target.value)} placeholder="https://pr-12.preview.example.com" /></Field></div>
                )}>{preview.trim() ? 'Preview address set' : 'Preview'}</Popover>
              )}
              <Button variant={showPages ? 'secondary' : 'primary'} icon="runs" disabled={busy || !env || !viewports.length} onClick={() => startRun()}>Run all scenarios</Button>
            </>
          )}
          <Menu iconOnly="more" label="Project actions" items={[
            { label: 'Run after a deploy…', disabled: !env, title: env ? undefined : 'Add an environment in the settings first', onSelect: () => setDeploying(true) },
            { label: 'Export', title: 'Settings, scripts and current references. Sign-in profiles and values of variables are left out.', onSelect: () => window.location.assign(`/api/projects/${projectId}/export`) },
            { label: 'Archive project', onSelect: () => void setProjectArchived(true) },
            { label: 'Delete project', danger: true, onSelect: () => void deleteProject() },
          ]} />
        </>
      )} />

      <Tabs id="project" label="Project" value={tab} tabs={[...TABS]} className="border-b border-line"
        onChange={(t) => navigate(`/projects?id=${projectId}${t === 'scenarios' ? '' : `&tab=${t}`}`, { replace: true })} />

      <TabPanel id="project" tab="scenarios" active={tab === 'scenarios'} className="space-y-4">
        {notice && <Notice tone="ok" role="status" onDismiss={() => setNotice(null)}>{notice}</Notice>}
        <SetupChecklist projectId={projectId} version={project} navigate={navigate} onAddPages={() => setPagesOpen(true)} onRun={() => void startRun()} onAfterDeploy={() => setDeploying(true)}
          onOpenScenario={(id) => { const s = project.scenarios.find((x) => x.id === id); if (s) setEditing(s); }} />
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-auto text-sm text-muted">{plural(project.scenarios.length, 'scenario')}</span>
          <Button icon="plus" onClick={() => setAdding(true)}>Add scenario</Button>
          <Button onClick={() => setPagesOpen(!showPages)} aria-expanded={showPages}>{showPages ? 'Close pages' : 'Add pages'}</Button>
        </div>
        {showPages && <AddPages projectId={projectId} environments={project.settings.environments} viewports={allViewports}
          startGroups={startGroups} profiles={Object.keys(project.settings.authProfiles ?? {})} onAdded={(runId) => navigate(`/runs?id=${runId}`)} />}
        {empty ? (
          <EmptyState title="No scenarios yet">Add pages to capture them as they are, or add a scenario to click, type or sign in first.</EmptyState>
        ) : (
          <Table head={['Name', 'Last run', 'Tags', 'Viewports', <span key="a" className="sr-only">Actions</span>]}>
            {project.scenarios.map((s) => (
              <Row key={s.id}>
                <Cell><button onClick={() => setEditing(s)} className="ctl text-left font-medium hover:underline" title={s.script_path}>{s.name}</button>{s.rows !== null && <span className="block text-sm text-muted">{plural(s.rows, 'row')}</span>}{s.start_group && <span className="block text-sm text-muted">starts with {s.start_group}</span>}</Cell>
                <Cell label="Last run">{results && (results.of.has(s.id)
                  ? <button onClick={() => navigate(`/runs?id=${results.runId}`)} title="Open the last run" className="ctl inline-flex items-center"><StatusBadge status={results.of.get(s.id)!} /></button>
                  : <span className="text-sm text-muted" title="The last run of this project did not include it">not included</span>)}</Cell>
                <Cell label={s.tags.length ? 'Tags' : undefined} className="text-muted">{s.tags.join(', ')}</Cell>
                <Cell label="Viewports" className="text-muted">{s.viewports.join(', ')}</Cell>
                <Cell className="md:w-px">
                  <span className="-ml-2 flex items-center gap-1 md:-my-1 md:ml-0 md:justify-end">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(s)}>Open<span className="sr-only"> {s.name}</span></Button>
                    <Button size="sm" variant="ghost" disabled={busy || !env || !viewports.length} onClick={() => startRun([s.id])}>Run<span className="sr-only"> {s.name}</span></Button>
                    <Menu size="sm" iconOnly="more" label={`More actions for ${s.name}`} items={[...(env && viewports.length && !s.tags.length ? s.row_tags.map((t) => ({ label: `Run rows tagged “${t}”`, onSelect: () => void startRun([s.id], t) })) : []), { label: 'Table…', onSelect: () => setTabling(s) }, { label: 'Start with…', onSelect: () => setStarting(s) }, { label: 'Archive', onSelect: () => void setScenarioArchived(s, true) }, { label: 'Delete', danger: true, onSelect: () => void deleteScenario(s) }]} />
                  </span>
                </Cell>
              </Row>
            ))}
          </Table>
        )}
        {project.archivedScenarios.length > 0 && (
          <details>
            <summary className="text-sm text-muted">Archived scenarios ({project.archivedScenarios.length})</summary>
            <ul className="mt-1">
              {project.archivedScenarios.map((s) => <li key={s.id} className="flex items-center gap-2"><span>{s.name}</span><Button size="sm" variant="link" onClick={() => setScenarioArchived(s, false)}>Restore<span className="sr-only"> {s.name}</span></Button><Button size="sm" variant="danger-quiet" onClick={() => void deleteScenario(s)}>Delete<span className="sr-only"> {s.name}</span></Button></li>)}
            </ul>
          </details>
        )}
      </TabPanel>

      <TabPanel id="project" tab="insights" active={tab === 'insights'} className="pt-2">
        {tab === 'insights' && <ProjectInsights projectId={projectId} navigate={navigate} />}
      </TabPanel>

      <TabPanel id="project" tab="access" active={tab === 'access'} className="max-w-4xl space-y-10 pt-2">
        <AuthProfiles projectId={projectId} environments={environments.map(([k]) => k)} profiles={project.settings.authProfiles ?? {}} onChanged={load} onError={onError} />
        <SecretVariables projectId={projectId} names={Object.keys(project.settings.secretEnv ?? {}).sort()} onChanged={load} onError={onError} />
      </TabPanel>

      <TabPanel id="project" tab="settings" active={tab === 'settings'}>
        <ProjectSettings project={project} onSaved={load} onError={onError} />
      </TabPanel>

      {deploying && env && <AfterDeployDialog project={project} environment={env} onClose={() => setDeploying(false)} />}
      {adding && <NewScenarioDialog projectId={projectId} viewportNames={allViewports} onClose={() => setAdding(false)} onAdded={() => { setAdding(false); void load(); }} />}
      {starting && <StartWithDialog scenario={starting} groups={startGroups} onClose={() => setStarting(null)} onSaved={() => { setStarting(null); void load(); }} />}
      {tabling && <TableDialog scenario={tabling} onClose={() => setTabling(null)} onSaved={(m) => { setTabling(null); setNotice(m); void load(); }} />}
      {editing && (
        <Suspense fallback={null}><ScenarioStudio
          scenario={editing}
          project={{ projectId: project.id, environments: project.settings.environments, viewports: project.settings.viewports, authProfiles: project.settings.authProfiles ?? {}, env: project.settings.env ?? {}, stepGroups: project.settings.stepGroups ?? {} }}
          onClose={() => { setEditing(null); if (openScenarioId) navigate(`/projects?id=${projectId}`); }}
          onChanged={load}
        /></Suspense>
      )}
    </div>
  );
}
