import { useEffect, useState } from 'react';
import { api } from '../lib/api';

interface RunRow {
  id: string; project_name: string; environment: string; status: string; cancel_requested: boolean;
  created_at: string; started_at: string | null; finished_at: string | null; item_total: number; item_finished: number;
}
interface RunItem {
  id: string; scenario_name: string; viewport: string; status: string; attempts: number; error: string | null;
  capture_count: number; diagnostics: { consoleErrors?: string[]; failedRequests?: string[]; pageErrors?: string[]; browserVersion?: string };
}
interface RunDetail extends RunRow { items: RunItem[]; captureCounts: Record<string, number>; base_url: string; requested_by: string }

const STATUS_STYLE: Record<string, string> = {
  queued: 'bg-slate-200 text-slate-800 dark:bg-slate-700 dark:text-slate-100',
  running: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-100',
  completed: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-100',
  cancelled: 'bg-zinc-200 text-zinc-700 dark:bg-zinc-700 dark:text-zinc-200',
  done: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900 dark:text-emerald-100',
  script_failure: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-100',
  infra_failure: 'bg-orange-100 text-orange-800 dark:bg-orange-900 dark:text-orange-100',
};

export const Badge = ({ status }: { status: string }) => (
  <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${STATUS_STYLE[status] ?? 'bg-slate-100 text-slate-700'}`}>
    {status.replace(/_/g, ' ')}
  </span>
);

export function RunsPage({ navigate, runId }: { navigate: (to: string) => void; runId: string | null }) {
  const [runs, setRuns] = useState<RunRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const tick = () => api<RunRow[]>('/api/runs').then((r) => alive && setRuns(r)).catch((e) => alive && setError(e.message));
    tick();
    const t = setInterval(tick, 2000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  return (
    <div className="flex h-full">
      <section className="w-96 shrink-0 overflow-auto border-r border-slate-200 dark:border-slate-800">
        <header className="border-b border-slate-200 px-3 py-2 font-semibold dark:border-slate-800">Test runs</header>
        {error && <p className="p-3 text-red-600">{error}</p>}
        <ul>
          {(runs ?? []).map((r) => (
            <li key={r.id}>
              <button onClick={() => navigate(`/runs?id=${r.id}`)}
                className={`w-full border-b border-slate-100 px-3 py-2 text-left dark:border-slate-900 ${runId === r.id ? 'bg-blue-50 dark:bg-slate-800' : 'hover:bg-slate-50 dark:hover:bg-slate-900'}`}>
                <div className="flex items-center justify-between">
                  <span className="font-medium">{r.project_name} · {r.environment}</span>
                  <Badge status={r.cancel_requested && r.status !== 'cancelled' ? 'cancelled' : r.status} />
                </div>
                <div className="text-xs text-slate-500">{new Date(r.created_at).toLocaleString()} · {r.item_finished}/{r.item_total} items</div>
              </button>
            </li>
          ))}
          {runs?.length === 0 && <li className="p-3 text-slate-500">No runs yet. Start one from Projects.</li>}
        </ul>
      </section>
      <section className="min-w-0 flex-1 overflow-auto p-4">
        {runId ? <RunDetailView key={runId} runId={runId} navigate={navigate} /> : <p className="text-slate-500">Select a run to see per-scenario progress and diagnostics.</p>}
      </section>
    </div>
  );
}

function RunDetailView({ runId, navigate }: { runId: string; navigate: (to: string) => void }) {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = () => api<RunDetail>(`/api/runs/${runId}`).then((r) => alive && setRun(r)).catch((e) => alive && setError(e.message));
    tick();
    const t = setInterval(() => { if (run?.status !== 'completed' && run?.status !== 'cancelled') tick(); }, 1500);
    return () => { alive = false; clearInterval(t); };
  }, [runId, run?.status]);

  if (error) return <p className="text-red-600">{error}</p>;
  if (!run) return <p className="text-slate-500">Loading…</p>;
  const active = run.status === 'queued' || run.status === 'running';
  const counts = Object.entries(run.captureCounts);

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold">{run.project_name} · {run.environment}</h1>
          <div className="mono text-xs text-slate-500">{run.base_url} · started by {run.requested_by}</div>
          <div className="mt-1 flex items-center gap-2"><Badge status={run.cancel_requested && run.status !== 'cancelled' ? 'cancelled' : run.status} />
            <span className="text-xs text-slate-500">{run.item_finished}/{run.item_total} items finished</span></div>
        </div>
        <div className="flex gap-2">
          <button onClick={() => navigate(`/review?runId=${run.id}`)} className="rounded border border-slate-300 px-3 py-1.5 dark:border-slate-700">Open in review</button>
          <button disabled={!active || run.cancel_requested}
            onClick={() => window.confirm('Cancel this run? Running browsers will be terminated.') && api(`/api/runs/${run.id}/cancel`, { body: {} }).then(() => setError(null)).catch((e) => setError(e.message))}
            className="rounded bg-red-600 px-3 py-1.5 text-white disabled:opacity-40">Cancel run</button>
        </div>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      <div className="flex flex-wrap gap-2 text-xs">
        {counts.length === 0 && <span className="text-slate-500">No captures recorded yet.</span>}
        {counts.map(([k, n]) => <span key={k} className="rounded border border-slate-300 px-2 py-1 dark:border-slate-700"><Badge status={k} /> {n}</span>)}
      </div>
      <table className="w-full text-left text-sm">
        <thead className="text-xs uppercase text-slate-500">
          <tr><th className="py-1">Scenario</th><th>Viewport</th><th>Status</th><th>Captures</th><th>Attempts</th><th>Detail</th></tr>
        </thead>
        <tbody>
          {run.items.map((i) => (
            <tr key={i.id} className="border-t border-slate-200 align-top dark:border-slate-800">
              <td className="py-2 font-medium">{i.scenario_name}</td>
              <td>{i.viewport}</td>
              <td><Badge status={i.status} /></td>
              <td>{i.capture_count}</td>
              <td>{i.attempts}</td>
              <td className="max-w-md text-xs text-slate-600 dark:text-slate-300">
                {i.error && <div className="text-red-600">{i.error}</div>}
                {i.diagnostics?.pageErrors?.map((e, k) => <div key={k} className="mono">page error: {e}</div>)}
                {i.diagnostics?.consoleErrors?.slice(0, 5).map((e, k) => <div key={k} className="mono">console: {e}</div>)}
                {i.diagnostics?.failedRequests?.slice(0, 5).map((e, k) => <div key={k} className="mono">request: {e}</div>)}
                {i.diagnostics?.browserVersion && <div className="text-slate-400">{i.diagnostics.browserVersion}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
