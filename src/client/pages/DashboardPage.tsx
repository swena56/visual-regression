import { useCallback, useEffect, useState } from 'react';
import { confirmDialog } from '../components/Dialogs';
import { ago, plural, outcomeText, type RunOutcome } from '../lib/format';
import { api, ApiError } from '../lib/api';
import { Button, Card, Cell, cx, EmptyState, Input, Loading, Menu, PageHeader, Row, Select, StatusBadge, Table } from '../ui';

interface Schedule { id: string; environment: string; interval_minutes: number | null; cron: string | null; timezone: string; enabled: boolean; next_run_at: string; last_run_id: string | null; last_attempt_at: string | null; last_error: string | null }
interface ProjectCard {
  id: string; name: string; environments: string[]; scenario_count: number; pending_review: number; review_run_id: string | null;
  last_run: { id: string; environment: string; status: string; requested_by: string; created_at: string; items: number } & RunOutcome | null;
  schedules: Schedule[];
}
interface RecentRun extends RunOutcome { id: string; project_name: string; environment: string; status: string; requested_by: string; created_at: string }
interface Dashboard { projects: ProjectCard[]; recentRuns: RecentRun[] }

const isBad = (p: ProjectCard) => ['failed', 'incomplete'].includes(p.last_run?.outcome ?? '');
const INTERVALS = [15, 60, 240, 1440];
const fmt = (s: string | null) => (s ? new Date(s).toLocaleString() : '—');

/** Status of each project at a glance, what needs review, and the schedules that keep it current. */
export function DashboardPage({ navigate, onError }: { navigate: (to: string) => void; onError: (m: string) => void }) {
  const [data, setData] = useState<Dashboard | null>(null);
  const load = useCallback(() => api<Dashboard>('/api/dashboard').then(setData).catch((e) => onError(msg(e))), [onError]);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, [load]);

  if (!data) return <Loading what="the dashboard" />;
  if (data.projects.length === 0) {
    return <EmptyState title="No projects yet" action={<Button variant="primary" icon="plus" onClick={() => navigate('/projects?new=1')}>New project</Button>}>Create a project to start checking how its pages look.</EmptyState>;
  }

  const act = async (fn: () => Promise<unknown>) => {
    try { await fn(); await load(); } catch (e) { onError(msg(e)); }
  };

  // What needs someone first, then what failed, then the rest by name.
  const urgency = (p: ProjectCard) => (p.pending_review > 0 ? 0 : isBad(p) ? 1 : 2);
  const projects = [...data.projects].sort((a, b) => urgency(a) - urgency(b) || a.name.localeCompare(b.name));
  const waiting = projects.reduce((n, p) => n + p.pending_review, 0);

  return (
    <div className="h-full overflow-auto p-4 md:p-6">
      <div className="mx-auto max-w-6xl space-y-8">
        <PageHeader title="Dashboard" meta={waiting ? `${plural(waiting, 'checkpoint')} waiting for review` : 'Nothing is waiting for review'} />
        <section aria-label="Projects" className="grid items-start gap-3 lg:grid-cols-2">
          {projects.map((p) => <ProjectStatus key={p.id} p={p} navigate={navigate} act={act} onAdded={load} onError={onError} />)}
        </section>
        <section>
          <h2 className="mb-2 text-lg font-semibold">Recent runs</h2>
          {data.recentRuns.length === 0 ? <EmptyState title="No runs yet">Start one from a project, or let a schedule or CI do it.</EmptyState> : (
            <Table head={['Project', 'Result', 'To do', 'Environment', 'Started by', 'Started']}>
              {data.recentRuns.map((r) => (
                <Row key={r.id}>
                  <Cell><button onClick={() => navigate(`/runs?id=${r.id}`)} className="ctl text-left font-medium hover:underline">{r.project_name}</button></Cell>
                  <Cell><StatusBadge status={r.outcome} /></Cell>
                  <Cell label="To do" className="text-muted">{outcomeText(r) || 'nothing'}</Cell>
                  <Cell label="Environment" className="text-muted">{r.environment}</Cell>
                  <Cell label="Started by" className="text-muted">{r.requested_by}</Cell>
                  <Cell label="Started" className="text-muted" title={fmt(r.created_at)}>{ago(r.created_at)}</Cell>
                </Row>
              ))}
            </Table>
          )}
        </section>
      </div>
    </div>
  );
}

/** A card for a project: what waits for review, how its last run went, and its schedules. */
function ProjectStatus({ p, navigate, act, onAdded, onError }: {
  p: ProjectCard; navigate: (to: string) => void; act: (fn: () => Promise<unknown>) => Promise<void>; onAdded: () => void; onError: (m: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const failing = p.schedules.filter((s) => s.last_error).length;
  const remove = async (s: Schedule) => {
    if (await confirmDialog({ title: 'Delete this schedule?', message: 'Runs already started are not affected.', confirmLabel: 'Delete schedule', danger: true })) await act(() => api(`/api/schedules/${s.id}`, { method: 'DELETE' }));
  };
  return (
    <Card>
      <div className="px-4 pb-3 pt-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="min-w-0"><button onClick={() => navigate(`/projects?id=${p.id}`)} className="ctl max-w-full truncate text-left text-lg font-semibold hover:underline">{p.name}</button></h2>
          {p.last_run && <button onClick={() => navigate(`/runs?id=${p.last_run!.id}`)} className="ctl inline-flex shrink-0 items-center hover:underline" title="Open the last run"><StatusBadge status={p.last_run.outcome} /></button>}
        </div>
        <p className="text-sm text-muted">{p.last_run ? [`Last run ${ago(p.last_run.created_at)} on ${p.last_run.environment}`, outcomeText(p.last_run)].filter(Boolean).join(' · ') : 'No runs yet'}</p>
      </div>
      <div className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 border-t border-line px-4 py-2">
        <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)} className={cx('-ml-2 mr-auto', failing > 0 ? 'text-bad' : 'text-muted')}>
          {failing ? `${plural(failing, 'schedule')} failed to start` : p.schedules.length ? plural(p.schedules.length, 'schedule') : 'No schedule'}
        </Button>
        {p.pending_review > 0
          ? <Button size="sm" variant="primary" onClick={() => navigate(`/review?runId=${p.review_run_id}`)}>Review {plural(p.pending_review, 'checkpoint')}</Button>
          : isBad(p) ? <Button size="sm" onClick={() => navigate(`/runs?id=${p.last_run!.id}`)}>See what went wrong</Button>
            : !p.last_run ? <Button size="sm" onClick={() => navigate(`/projects?id=${p.id}`)}>{p.scenario_count ? 'Start the first run' : 'Add pages'}</Button>
              : <span className="text-sm text-muted">Nothing to review</span>}
      </div>
      {open && (
        <div className="border-t border-line px-4 py-3">
          {p.schedules.length === 0 && <p className="text-sm text-muted">Runs start only by hand or from CI. Add a schedule to run this project regularly.</p>}
          <ul>
            {p.schedules.map((s) => (
              <li key={s.id} className="flex items-center gap-2 py-1">
                <div className="min-w-0 flex-1">
                  {s.cron ? <><code className="text-sm">{s.cron}</code> <span className="text-sm text-muted">({s.timezone})</span></> : `Every ${fmtInterval(s.interval_minutes ?? 0)}`} on {s.environment}
                  <span className="text-sm text-muted"> · {s.enabled ? `next ${fmt(s.next_run_at)}` : 'paused'}</span>
                  {s.last_error && <span className="block text-sm text-bad" title={`Last attempt ${fmt(s.last_attempt_at)}`}>Last start failed: {s.last_error}</span>}
                </div>
                <Menu size="sm" iconOnly="more" label="Schedule actions" items={[
                  { label: s.enabled ? 'Pause' : 'Resume', onSelect: () => void act(() => api(`/api/schedules/${s.id}`, { method: 'PATCH', body: { enabled: !s.enabled } })) },
                  { label: 'Delete', danger: true, onSelect: () => void remove(s) },
                ]} />
              </li>
            ))}
          </ul>
          {p.environments.length > 0 && <AddSchedule projectId={p.id} environments={p.environments} onAdded={onAdded} onError={onError} />}
        </div>
      )}
    </Card>
  );
}

const LOCAL_TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } })();
const CRON = 'cron';

function AddSchedule({ projectId, environments, onAdded, onError }: { projectId: string; environments: string[]; onAdded: () => void; onError: (m: string) => void }) {
  const [env, setEnv] = useState(environments[0]);
  const [timing, setTiming] = useState<string>('60');
  const [cron, setCron] = useState('0 6 * * 1-5');
  const [timezone, setTimezone] = useState(LOCAL_TZ);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    setBusy(true);
    try {
      const body = timing === CRON
        ? { environment: env, cron, timezone }
        : { environment: env, intervalMinutes: Number(timing) };
      await api(`/api/projects/${projectId}/schedules`, { body });
      onAdded();
    } catch (e) { onError(msg(e)); } finally { setBusy(false); }
  };
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <Select aria-label="Environment" value={env} onChange={(e) => setEnv(e.target.value)}>{environments.map((n) => <option key={n}>{n}</option>)}</Select>
      <Select aria-label="When" value={timing} onChange={(e) => setTiming(e.target.value)}>
        {INTERVALS.map((m) => <option key={m} value={String(m)}>every {fmtInterval(m)}</option>)}
        <option value={CRON}>cron expression…</option>
      </Select>
      {timing === CRON && (
        <>
          <Input aria-label="Cron expression" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="min hour day month weekday"
            title="Five fields: minute hour day-of-month month day-of-week. Example: 0 6 * * 1-5 runs at 06:00 on weekdays." className="mono w-36" />
          <Input aria-label="Time zone" value={timezone} onChange={(e) => setTimezone(e.target.value)} placeholder="Europe/Berlin" title="IANA time zone name, for example UTC, America/New_York or Europe/Berlin" className="w-40" />
        </>
      )}
      <Button disabled={busy} onClick={add}>Add schedule</Button>
    </div>
  );
}

function fmtInterval(m: number): string {
  if (m % 1440 === 0) return `${m / 1440} day${m === 1440 ? '' : 's'}`;
  if (m % 60 === 0) return `${m / 60} h`;
  return `${m} min`;
}

function msg(e: unknown): string {
  return e instanceof ApiError ? (e.body?.message ?? e.message) : String(e);
}
