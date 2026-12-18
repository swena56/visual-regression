import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { Badge } from './RunsPage';

interface Schedule { id: string; environment: string; interval_minutes: number; enabled: boolean; next_run_at: string; last_run_id: string | null }
interface ProjectCard {
  id: string; name: string; environments: string[]; scenario_count: number; pending_review: number;
  last_run: { id: string; environment: string; status: string; requested_by: string; created_at: string; items: number; problems: number } | null;
  schedules: Schedule[];
}
interface RecentRun { id: string; project_name: string; environment: string; status: string; requested_by: string; created_at: string; problems: number }
interface Dashboard { projects: ProjectCard[]; recentRuns: RecentRun[] }

const INTERVALS = [15, 60, 240, 1440];
const fmt = (s: string | null) => (s ? new Date(s).toLocaleString() : '—');
const ago = (s: string | null) => {
  if (!s) return '—';
  const m = Math.round((Date.now() - new Date(s).getTime()) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

/** Status of each project at a glance, what needs review, and the schedules that keep it current. */
export function DashboardPage({ navigate, onError }: { navigate: (to: string) => void; onError: (m: string) => void }) {
  const [data, setData] = useState<Dashboard | null>(null);
  const load = useCallback(() => api<Dashboard>('/api/dashboard').then(setData).catch((e) => onError(msg(e))), [onError]);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 15_000);
    return () => clearInterval(t);
  }, [load]);

  if (!data) return <p className="text-slate-500">Loading…</p>;
  if (data.projects.length === 0) {
    return <p className="text-slate-500">No projects yet. Create one on the Projects page.</p>;
  }

  const act = async (fn: () => Promise<unknown>) => {
    try { await fn(); await load(); } catch (e) { onError(msg(e)); }
  };

  return (
    <div className="space-y-6">
      <h1 className="text-xl font-semibold">Dashboard</h1>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {data.projects.map((p) => (
          <section key={p.id} className="rounded-lg border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
            <div className="flex items-baseline justify-between gap-2">
              <h2 className="font-semibold">{p.name}</h2>
              <span className="text-xs text-slate-500">{p.scenario_count} scenario(s)</span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
              {p.last_run ? (
                <>
                  <Badge status={p.last_run.status} />
                  <span className="text-slate-500">{p.last_run.environment} · {ago(p.last_run.created_at)} · {p.last_run.problems > 0 ? `${p.last_run.problems} problem(s)` : 'no problems'}</span>
                  <button onClick={() => navigate(`/runs?id=${p.last_run!.id}`)} className="text-xs text-blue-600 underline">open</button>
                </>
              ) : <span className="text-slate-500">No runs yet</span>}
            </div>
            <div className="mt-2 text-sm">
              {p.pending_review > 0
                ? <button onClick={() => navigate('/review')} className="text-amber-700 underline dark:text-amber-300">{p.pending_review} capture(s) waiting for review</button>
                : <span className="text-slate-500">Nothing waiting for review</span>}
            </div>

            <div className="mt-4 border-t border-slate-200 pt-3 dark:border-slate-800">
              <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">Schedules</div>
              {p.schedules.length === 0 && <p className="text-xs text-slate-500">None. Runs happen only when started by hand or CI.</p>}
              <ul className="space-y-1 text-sm">
                {p.schedules.map((s) => (
                  <li key={s.id} className="flex items-center gap-2">
                    <span className="flex-1">every {fmtInterval(s.interval_minutes)} on {s.environment}
                      <span className="text-xs text-slate-500"> · {s.enabled ? `next ${fmt(s.next_run_at)}` : 'paused'}</span></span>
                    <button onClick={() => act(() => api(`/api/schedules/${s.id}`, { method: 'PATCH', body: { enabled: !s.enabled } }))} className="text-xs underline">{s.enabled ? 'pause' : 'resume'}</button>
                    <button onClick={() => { if (confirm('Delete this schedule?')) void act(() => api(`/api/schedules/${s.id}`, { method: 'DELETE' })); }} className="text-xs text-red-600">delete</button>
                  </li>
                ))}
              </ul>
              {p.environments.length > 0 && <AddSchedule projectId={p.id} environments={p.environments} onAdded={load} onError={onError} />}
            </div>
          </section>
        ))}
      </div>

      <section>
        <h2 className="mb-2 font-semibold">Recent runs</h2>
        <div className="overflow-auto rounded-lg border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-500">
              <tr><th className="px-3 py-2">Project</th><th className="px-3 py-2">Environment</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">Started by</th><th className="px-3 py-2">Started</th><th className="px-3 py-2">Problems</th></tr>
            </thead>
            <tbody>
              {data.recentRuns.map((r) => (
                <tr key={r.id} className="border-t border-slate-200 dark:border-slate-800">
                  <td className="px-3 py-2"><button onClick={() => navigate(`/runs?id=${r.id}`)} className="text-blue-600 underline">{r.project_name}</button></td>
                  <td className="px-3 py-2">{r.environment}</td>
                  <td className="px-3 py-2"><Badge status={r.status} /></td>
                  <td className="px-3 py-2 text-slate-500">{r.requested_by}</td>
                  <td className="px-3 py-2 text-slate-500">{fmt(r.created_at)}</td>
                  <td className="px-3 py-2">{r.problems}</td>
                </tr>
              ))}
              {data.recentRuns.length === 0 && <tr><td className="px-3 py-3 text-slate-500" colSpan={6}>No runs yet.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

function AddSchedule({ projectId, environments, onAdded, onError }: { projectId: string; environments: string[]; onAdded: () => void; onError: (m: string) => void }) {
  const [env, setEnv] = useState(environments[0]);
  const [interval, setInterval] = useState(60);
  const [busy, setBusy] = useState(false);
  const add = async () => {
    setBusy(true);
    try {
      await api(`/api/projects/${projectId}/schedules`, { body: { environment: env, intervalMinutes: interval } });
      onAdded();
    } catch (e) { onError(msg(e)); } finally { setBusy(false); }
  };
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
      <select value={env} onChange={(e) => setEnv(e.target.value)} className="rounded border border-slate-300 bg-transparent px-1 py-0.5 dark:border-slate-700 dark:bg-slate-900">
        {environments.map((n) => <option key={n}>{n}</option>)}
      </select>
      <select value={interval} onChange={(e) => setInterval(Number(e.target.value))} className="rounded border border-slate-300 bg-transparent px-1 py-0.5 dark:border-slate-700 dark:bg-slate-900">
        {INTERVALS.map((m) => <option key={m} value={m}>every {fmtInterval(m)}</option>)}
      </select>
      <button disabled={busy} onClick={add} className="rounded border border-slate-300 px-2 py-0.5 disabled:opacity-40 dark:border-slate-700">Add schedule</button>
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
