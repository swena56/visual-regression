import { useEffect, useState } from 'react';
import { api, ApiError, artifactUrl } from '../lib/api';

interface Head {
  id: string; viewport: string; browser_key: string; current_revision: number; current_sha256: string | null;
  updated_at: string; key: string; scenario_name: string; project_name: string;
}
interface Revision {
  revision: number; kind: string; sha256: string; previous_revision: number; rolled_back_to: number | null;
  reviewer: string; comment: string; script_revision: string; created_at: string; source_run_id: string | null;
}

export function ReferencesPage() {
  const [heads, setHeads] = useState<Head[] | null>(null);
  const [selected, setSelected] = useState<Head | null>(null);
  const [revisions, setRevisions] = useState<Revision[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');

  const load = () => api<Head[]>('/api/references').then(setHeads).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);
  useEffect(() => {
    if (!selected) return;
    api<Revision[]>(`/api/references/${selected.id}/revisions`).then(setRevisions).catch((e) => setError(e.message));
  }, [selected?.id, selected?.current_revision]);

  const rollback = async (rev: Revision) => {
    if (!selected) return;
    const comment = window.prompt(`Roll back ${selected.scenario_name} · ${selected.key} (${selected.viewport}) to r${rev.revision}?\nA new revision is added; history is kept. Comment:`, `rollback to r${rev.revision}`);
    if (comment === null) return;
    try {
      await api(`/api/references/${selected.id}/rollback`, {
        body: { toRevision: rev.revision, expectedRevision: selected.current_revision, comment },
      });
      setError(null);
      await load();
      const fresh = (await api<Head[]>('/api/references')).find((h) => h.id === selected.id);
      if (fresh) setSelected(fresh);
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409 ? 'Reference changed since you opened it. Reload and try again.' : (e as Error).message);
    }
  };

  const shown = (heads ?? []).filter((h) => !filter || `${h.scenario_name} ${h.key} ${h.viewport}`.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="flex h-full">
      <section className="flex w-[26rem] shrink-0 flex-col border-r border-slate-200 dark:border-slate-800">
        <header className="space-y-2 border-b border-slate-200 p-3 dark:border-slate-800">
          <h2 className="font-semibold">Reference library</h2>
          <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filter scenario, checkpoint, viewport"
            className="w-full rounded border border-slate-300 bg-transparent px-2 py-1 text-xs dark:border-slate-700" />
          <p className="text-xs text-slate-500">{heads?.length ?? 0} reference head(s). {heads?.filter((h) => h.current_revision === 0).length ?? 0} missing.</p>
        </header>
        <ul className="flex-1 overflow-auto">
          {shown.map((h) => (
            <li key={h.id}>
              <button onClick={() => setSelected(h)}
                className={`flex w-full items-center gap-2 border-b border-slate-100 px-3 py-2 text-left dark:border-slate-900 ${selected?.id === h.id ? 'bg-blue-50 dark:bg-slate-800' : 'hover:bg-slate-50 dark:hover:bg-slate-900'}`}>
                {h.current_sha256 ? <img src={artifactUrl(h.current_sha256) ?? ''} alt="" loading="lazy" className="h-10 w-14 rounded border border-slate-200 object-cover dark:border-slate-700" />
                  : <div className="flex h-10 w-14 items-center justify-center rounded border border-dashed border-slate-300 text-[10px] text-slate-400">none</div>}
                <div className="min-w-0">
                  <div className="truncate font-medium">{h.scenario_name} · {h.key}</div>
                  <div className="text-xs text-slate-500">{h.viewport} · {h.browser_key} · r{h.current_revision}</div>
                </div>
              </button>
            </li>
          ))}
          {heads?.length === 0 && <li className="p-3 text-slate-500">No references yet. Promote captures from the Review Queue to create baselines.</li>}
        </ul>
      </section>
      <section className="min-w-0 flex-1 overflow-auto p-4">
        {error && <p className="mb-3 rounded border border-red-300 bg-red-50 p-2 text-red-800 dark:bg-red-950 dark:text-red-200">{error}</p>}
        {!selected && <p className="text-slate-500">Select a reference to see its revision history. Rollbacks add a new revision; older entries are never removed.</p>}
        {selected && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h1 className="text-lg font-semibold">{selected.scenario_name} · <span className="mono">{selected.key}</span></h1>
                <p className="text-xs text-slate-500">{selected.project_name} · {selected.viewport} · {selected.browser_key} · current r{selected.current_revision}</p>
              </div>
            </div>
            <ol className="space-y-3">
              {revisions.map((r) => (
                <li key={r.revision} className="flex gap-3 rounded-lg border border-slate-200 p-3 dark:border-slate-800">
                  <img src={artifactUrl(r.sha256) ?? ''} alt={`r${r.revision}`} loading="lazy"
                    className="h-24 w-36 shrink-0 rounded border border-slate-200 object-contain checker dark:border-slate-700" />
                  <div className="min-w-0 flex-1 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold">r{r.revision}</span>
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 dark:bg-slate-800">{r.kind}{r.rolled_back_to ? ` to r${r.rolled_back_to}` : ''}</span>
                      {r.revision === selected.current_revision && <span className="text-emerald-700 dark:text-emerald-300">current</span>}
                    </div>
                    <div className="mt-1 text-slate-600 dark:text-slate-300">{r.reviewer} · {new Date(r.created_at).toLocaleString()}</div>
                    <div className="mt-1 text-slate-600 dark:text-slate-300">{r.comment || <i>no comment</i>}</div>
                    <div className="mono mt-1 text-[11px] text-slate-400">sha {r.sha256.slice(0, 16)} · previous r{r.previous_revision} · script {r.script_revision.slice(0, 12)}</div>
                  </div>
                  {r.revision !== selected.current_revision && (
                    <button onClick={() => rollback(r)} className="self-start rounded border border-slate-300 px-2 py-1 text-xs dark:border-slate-700">Restore this</button>
                  )}
                </li>
              ))}
              {revisions.length === 0 && <li className="text-slate-500">No revisions: this checkpoint has no reference yet.</li>}
            </ol>
          </div>
        )}
      </section>
    </div>
  );
}
