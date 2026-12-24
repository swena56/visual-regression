import { useCallback, useEffect, useState } from 'react';
import { confirmDialog } from '../components/Dialogs';
import { api } from '../lib/api';
import { plural } from '../lib/format';

const FINISHED = new Set(['done', 'script_failure', 'infra_failure', 'cancelled']);

interface RunRow {
  id: string; project_name: string; environment: string; status: string; cancel_requested: boolean;
  created_at: string; started_at: string | null; finished_at: string | null; item_total: number; item_finished: number;
  branch: string | null; commit_sha: string | null; baseline_branch: string;
}
interface RunItem {
  id: string; scenario_name: string; viewport: string; status: string; attempts: number; error: string | null;
  capture_count: number; diagnostics: { consoleErrors?: string[]; failedRequests?: string[]; pageHttpErrors?: string[]; pageErrors?: string[]; browserVersion?: string };
}
interface MissingReference { headId: string; scenario: string; key: string; viewport: string }
interface RunDetail extends RunRow { items: RunItem[]; captureCounts: Record<string, number>; base_url: string; requested_by: string;
  repository: string | null; build_url: string | null; status_reported: string | null; status_error: string | null; base_commits: string[] | null }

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
  <span className={`rounded px-1.5 py-0.5 text-[12px] font-medium ${STATUS_STYLE[status] ?? 'bg-slate-100 text-slate-700'}`}>
    {status.replace(/_/g, ' ')}
  </span>
);

export function RunsPage({ navigate, runId }: { navigate: (to: string) => void; runId: string | null }) {
  const [runs, setRuns] = useState<RunRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const tick = () => api<RunRow[]>('/api/runs').then((r) => alive && setRuns(r)).catch((e) => alive && setError(e.message));
    void tick();
    const t = setInterval(tick, 2000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  // With no run chosen, show the newest one rather than an empty pane.
  const shownId = runId ?? runs?.[0]?.id ?? null;

  return (
    <div className="flex h-full">
      <section className="w-96 shrink-0 overflow-auto border-r border-slate-200 dark:border-slate-800">
        <header className="flex h-11 items-center justify-between border-b border-slate-200 px-3 font-semibold dark:border-slate-800">Test runs{runs && <span className="text-xs font-normal text-muted">{runs.length} shown</span>}</header>
        {error && <p className="p-3 text-red-600">{error}</p>}
        <ul>
          {(runs ?? []).map((r) => (
            <li key={r.id}>
              <button onClick={() => navigate(`/runs?id=${r.id}`)}
                className={`w-full border-b border-slate-100 px-3 py-2 text-left dark:border-slate-900 ${shownId === r.id ? 'bg-blue-50 dark:bg-slate-800' : 'hover:bg-slate-50 dark:hover:bg-slate-900'}`}>
                <div className="flex items-center justify-between">
                  <span className="font-medium">{r.project_name} · {r.environment}</span>
                  <Badge status={r.cancel_requested && r.status !== 'cancelled' ? 'cancelled' : r.status} />
                </div>
                <div className="text-xs text-muted">{new Date(r.created_at).toLocaleString()} · {r.item_finished}/{plural(r.item_total, 'item')}</div>
                {(r.branch || r.commit_sha) && <div className="mono truncate text-xs text-muted">{[r.branch, r.commit_sha?.slice(0, 8)].filter(Boolean).join(' · ')}</div>}
              </button>
            </li>
          ))}
          {runs?.length === 0 && <li className="p-3 text-muted">No runs yet. Start one from Projects.</li>}
        </ul>
      </section>
      <section className="min-w-0 flex-1 overflow-auto p-4">
        {shownId ? <RunDetailView key={shownId} runId={shownId} navigate={navigate} />
          : runs && <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-muted"><p className="text-sm font-medium text-slate-700 dark:text-slate-200">No runs yet</p><p>Start a run from a project to see per-scenario progress and diagnostics here.</p><button onClick={() => navigate('/projects')} className="mt-1 rounded-md bg-blue-600 px-3 py-1.5 text-white hover:bg-blue-700">Go to projects</button></div>}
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
    void tick();
    const t = setInterval(() => { if (run?.status !== 'completed' && run?.status !== 'cancelled') void tick(); }, 1500);
    return () => { alive = false; clearInterval(t); };
  }, [runId, run?.status]);

  // Approved pages this run should have captured. Asked for once the run is over; the server decides.
  const [missing, setMissing] = useState<MissingReference[]>([]);
  const [retireError, setRetireError] = useState<string | null>(null);
  const loadMissing = useCallback(() => api<{ missingReferences?: MissingReference[] }>(`/api/runs/${runId}/verdict`)
    .then((v) => setMissing(v.missingReferences ?? [])).catch((e: Error) => setRetireError(e.message)), [runId]);
  const over = run?.id === runId && (run.status === 'completed' || run.status === 'cancelled');
  useEffect(() => { setMissing([]); setRetireError(null); if (over) void loadMissing(); }, [over, loadMissing]);

  const retire = async (refs: MissingReference[]) => {
    const what = refs.length === 1 ? `${refs[0].scenario} · ${refs[0].key} (${refs[0].viewport})` : `these ${refs.length} pages`;
    if (!(await confirmDialog({ title: `Retire ${what}?`, message: `${run?.baseline_branch ? `Runs of branch “${run.baseline_branch}” will` : 'Runs will'} no longer expect it. The reference image and its history are kept, and you can bring it back in the Reference Library.`, confirmLabel: 'Retire' }))) return;
    setRetireError(null);
    try {
      await api('/api/references/retirement', { body: { headIds: refs.map((m) => m.headId), retired: true, runId } });
      await loadMissing();
    } catch (e) {
      setRetireError((e as Error).message);
    }
  };

  if (error) return <p className="text-red-600">{error}</p>;
  if (!run) return <p className="text-muted">Loading…</p>;
  const active = run.status === 'queued' || run.status === 'running';
  const counts = Object.entries(run.captureCounts);
  const errorPages = run.items.filter((i) => i.diagnostics?.pageHttpErrors?.length).length;
  /** Captures without a reference: the first run of a page. */
  const newShots = run.captureCounts.missing_reference ?? 0;
  const finished = run.items.filter((i) => FINISHED.has(i.status)).length;
  const total = run.items.length;
  const pct = total ? Math.round((finished / total) * 100) : 0;

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-lg font-semibold">{run.project_name} · {run.environment}</h1>
          <div className="mono text-xs text-muted">{run.base_url} · started by {run.requested_by}</div>
          {(run.branch || run.commit_sha || run.build_url) && (
            <div className="mono text-xs text-muted">
              {[run.repository, run.branch, run.commit_sha?.slice(0, 8)].filter(Boolean).join(' · ')}
              {run.build_url && <> <a href={run.build_url} target="_blank" rel="noreferrer" className="text-link underline">CI build</a></>}
            </div>
          )}
          {run.baseline_branch && !run.base_commits && <div className="text-xs text-amber-700 dark:text-amber-300">The merge base of this branch is unknown, so it is compared with the default branch as it is now. Changes merged by others may show up here.</div>}
          {run.status_error && <div role="alert" className="text-xs text-amber-700 dark:text-amber-300">The commit status could not be sent: {run.status_error}</div>}
          <div className="mt-1 flex items-center gap-2"><Badge status={run.cancel_requested && run.status !== 'cancelled' ? 'cancelled' : run.status} />
            <span className="text-xs text-muted">{finished} of {plural(total, 'item')} finished</span></div>
          {active && (
            <div className="mt-2 h-1.5 w-72 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-800" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <div className="h-full rounded-full bg-blue-600 transition-[width] duration-500" style={{ width: `${pct}%` }} />
            </div>
          )}
        </div>
        <div className="flex gap-2">
          {run.status === 'completed' && newShots > 0 && (
            <button onClick={() => navigate(`/review?runId=${run.id}&new=1`)} className="rounded bg-blue-600 px-3 py-1.5 text-white">Review {plural(newShots, 'new screenshot')}</button>
          )}
          <button onClick={() => navigate(`/review?runId=${run.id}`)} disabled={counts.length === 0} className="rounded border border-slate-300 px-3 py-1.5 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:hover:bg-slate-800">Open in review</button>
          {active && <button disabled={run.cancel_requested}
            onClick={async () => (await confirmDialog({ title: 'Cancel this run?', message: 'Running browsers are terminated. Captures already taken are kept.', confirmLabel: 'Cancel run', cancelLabel: 'Keep running', danger: true })) && api(`/api/runs/${run.id}/cancel`, { body: {} }).then(() => setError(null)).catch((e) => setError(e.message))}
            className="rounded bg-red-600 px-3 py-1.5 text-white disabled:opacity-40">{run.cancel_requested ? 'Cancelling…' : 'Cancel run'}</button>}
        </div>
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {retireError && <p role="alert" className="text-sm text-red-600">{retireError}</p>}
      {missing.length > 0 && (
        <section aria-label="Pages not captured" className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          <div className="flex items-start justify-between gap-3">
            <p><b>Incomplete: {plural(missing.length, 'approved page was', 'approved pages were')} not captured.</b> If a capture step or screen size was removed by mistake, put it back. If the page is gone on purpose, retire it.</p>
            {missing.length > 1 && <button onClick={() => retire(missing)} className="shrink-0 rounded border border-amber-400 px-2 py-1 text-xs dark:border-amber-700">Retire all {missing.length}</button>}
          </div>
          <ul className="mt-2 max-h-60 space-y-1 overflow-auto">
            {missing.map((m) => (
              <li key={m.headId} className="flex items-center justify-between gap-3 border-t border-amber-200 pt-1 dark:border-amber-900">
                <span>{m.scenario} · <span className="mono">{m.key}</span> · {m.viewport}</span>
                <button onClick={() => retire([m])} aria-label={`Retire ${m.scenario} ${m.key} ${m.viewport}`} className="shrink-0 text-xs underline">Retire</button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {errorPages > 0 && (
        <p role="status" className="rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
          {plural(errorPages, 'item')} opened an error page, such as “not found”. See the details below before approving.
        </p>
      )}
      <div className="flex flex-wrap gap-2 text-xs">
        {counts.length === 0 && <span className="text-muted">{active ? 'No captures recorded yet.' : 'This run recorded no captures.'}</span>}
        {counts.map(([k, n]) => <span key={k} className="rounded border border-slate-300 px-2 py-1 dark:border-slate-700"><Badge status={k} /> {n}</span>)}
      </div>
      <div className="overflow-hidden rounded-lg border border-slate-200 dark:border-slate-800">
      <table className="w-full text-left text-sm">
        <thead className="bg-slate-50 text-xs text-muted dark:bg-slate-900">
          <tr><th className="px-3 py-2 font-medium">Scenario</th><th className="px-3 py-2 font-medium">Viewport</th><th className="px-3 py-2 font-medium">Status</th><th className="px-3 py-2 font-medium">Captures</th><th className="px-3 py-2 font-medium">Attempts</th><th className="px-3 py-2 font-medium">Detail</th></tr>
        </thead>
        <tbody>
          {run.items.map((i) => (
            <tr key={i.id} className="border-t border-slate-200 align-top dark:border-slate-800">
              <td className="px-3 py-2.5 font-medium">{i.scenario_name}</td>
              <td className="px-3 py-2.5">{i.viewport}</td>
              <td className="px-3 py-2.5"><Badge status={i.status} /></td>
              <td className="px-3 py-2.5">{i.capture_count}</td>
              <td className="px-3 py-2.5">{i.attempts}</td>
              <td className="max-w-md px-3 py-2.5 text-xs text-slate-600 dark:text-slate-300">
                {i.error && <div className="text-red-600">{i.error}</div>}
                {i.status === 'done' && i.capture_count === 0 && <div className="text-amber-700 dark:text-amber-300">Finished without capturing anything. Add a checkpoint step to the scenario.</div>}
                {i.diagnostics?.pageHttpErrors?.map((e, k) => <div key={k} className="text-amber-700 dark:text-amber-300">The server answered with an error page: {e}. Check the address before approving this screenshot.</div>)}
                {i.diagnostics?.pageErrors?.map((e, k) => <div key={k} className="mono">page error: {e}</div>)}
                {i.diagnostics?.consoleErrors?.slice(0, 5).map((e, k) => <div key={k} className="mono">console: {e}</div>)}
                {i.diagnostics?.failedRequests?.slice(0, 5).map((e, k) => <div key={k} className="mono">request: {e}</div>)}
                {i.diagnostics?.browserVersion && <div className="text-muted">{i.diagnostics.browserVersion}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </div>
  );
}
