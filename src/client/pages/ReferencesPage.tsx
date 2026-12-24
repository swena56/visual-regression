import { useEffect, useMemo, useState } from 'react';
import { confirmDialog, promptDialog } from '../components/Dialogs';
import { plural } from '../lib/format';
import { api, ApiError, artifactUrl, thumbUrl } from '../lib/api';
import { usePersisted } from '../lib/prefs';
import { Icon } from '../components/Icon';

interface Head {
  /** '' is the default branch. */
  branch: string;
  id: string; viewport: string; browser_key: string; current_revision: number; current_sha256: string | null;
  updated_at: string; retired_at: string | null; retired_by: string | null; key: string; scenario_name: string; project_name: string; project_id: string;
}
interface CoverageRow {
  project_name: string; scenario_name: string; key: string; viewport: string; browser_key: string;
  last_seen: string; current_revision: number; captures: number;
}
interface Revision {
  revision: number; kind: string; sha256: string; previous_revision: number; rolled_back_to: number | null;
  reviewer: string; comment: string; script_revision: string; created_at: string; source_run_id: string | null;
  source_capture_id: string | null; browser_key: string; viewport: string;
}

type GroupBy = 'none' | 'project' | 'scenario' | 'browser' | 'viewport';
type View = 'thumbs' | 'table';

const GROUPS: { id: GroupBy; label: string }[] = [
  { id: 'project', label: 'Project' },
  { id: 'scenario', label: 'Scenario' },
  { id: 'browser', label: 'Browser' },
  { id: 'viewport', label: 'Viewport' },
  { id: 'none', label: 'No grouping' },
];

const groupLabel = (h: Head, by: GroupBy): string => {
  switch (by) {
    case 'project': return h.project_name;
    case 'scenario': return h.scenario_name;
    case 'browser': return h.browser_key;
    case 'viewport': return h.viewport;
    default: return 'All references';
  }
};

const checkpointLabel = (h: Head) => `${h.scenario_name} · ${h.key}`;

/** Reference Library: browse heads (thumbnails or table), filter and group them, check coverage, and inspect revisions. */
export function ReferencesPage({ navigate }: { navigate: (to: string) => void }) {
  const [heads, setHeads] = useState<Head[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [project, setProject] = useState('');
  const [viewport, setViewport] = useState('');
  const [browser, setBrowser] = useState('');
  const [branch, setBranch] = useState('');
  const [missingOnly, setMissingOnly] = useState(false);
  const [view, setView] = usePersisted<View>('vr.refs.view', 'thumbs');
  const [groupBy, setGroupBy] = usePersisted<GroupBy>('vr.refs.group', 'project');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [revisions, setRevisions] = useState<Revision[] | null>(null);
  const [pick, setPick] = useState<number[]>([]);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());

  const [coverageRows, setCoverageRows] = useState<CoverageRow[] | null>(null);

  const load = () => {
    api<Head[]>('/api/references?allBranches=true').then(setHeads).catch((e: Error) => setError(e.message));
    api<CoverageRow[]>('/api/references/coverage').then(setCoverageRows).catch((e: Error) => setError(e.message));
  };
  useEffect(() => { load(); }, []);

  const selected = heads?.find((h) => h.id === selectedId) ?? null;
  const selectedRev = selected?.current_revision;

  // Revisions for the selected head. A stale response (the user moved on) is ignored.
  useEffect(() => {
    if (!selectedId) { setRevisions(null); return; }
    let current = true;
    setRevisions(null);
    setPick([]);
    api<Revision[]>(`/api/references/${selectedId}/revisions`)
      .then((r) => { if (current) setRevisions(r); })
      .catch((e: Error) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [selectedId, selectedRev]);

  const projects = useMemo(() => [...new Set((heads ?? []).map((h) => h.project_name))].sort(), [heads]);
  const viewports = useMemo(() => [...new Set((heads ?? []).map((h) => h.viewport))].sort(), [heads]);
  const browsers = useMemo(() => [...new Set((heads ?? []).map((h) => h.browser_key))].sort(), [heads]);

  const branches = useMemo(() => [...new Set((heads ?? []).map((h) => h.branch))].filter(Boolean).sort(), [heads]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (heads ?? []).filter((h) => h.branch === branch
      && (!q || `${h.project_name} ${h.scenario_name} ${h.key} ${h.viewport} ${h.browser_key}`.toLowerCase().includes(q))
      && (!project || h.project_name === project)
      && (!viewport || h.viewport === viewport)
      && (!browser || h.browser_key === browser)
      && (!missingOnly || h.current_revision === 0));
  }, [heads, search, project, viewport, browser, branch, missingOnly]);

  const groups = useMemo(() => {
    if (groupBy === 'none') return [{ key: 'all', items: shown }];
    const map = new Map<string, Head[]>();
    for (const h of shown) {
      const k = groupLabel(h, groupBy);
      map.set(k, [...(map.get(k) ?? []), h]);
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, items]) => ({ key, items }));
  }, [shown, groupBy]);

  // Coverage counts every checkpoint seen in runs (not only those already promoted).
  const coverage = useMemo(() => {
    const all = coverageRows ?? [];
    const withRef = all.filter((r) => r.current_revision > 0).length;
    const vps = [...new Set(all.map((r) => r.viewport))].sort();
    const byViewport = vps.map((v) => {
      const items = all.filter((r) => r.viewport === v);
      return { v, total: items.length, ok: items.filter((r) => r.current_revision > 0).length };
    });
    const missing = all.filter((r) => r.current_revision === 0);
    return { total: all.length, withRef, missing: missing.length, missingRows: missing, byViewport };
  }, [coverageRows]);

  const rollback = async (rev: Revision) => {
    if (!selected) return;
    const comment = await promptDialog({ title: `Roll back to r${rev.revision}?`, message: `${selected.scenario_name} · ${selected.key} (${selected.viewport}). A new revision is added; history is kept.`, label: 'Comment', defaultValue: `rollback to r${rev.revision}`, confirmLabel: 'Roll back' });
    if (comment === null) return;
    try {
      await api(`/api/references/${selected.id}/rollback`, {
        body: { toRevision: rev.revision, expectedRevision: selected.current_revision, comment },
      });
      setError(null);
      setNotice(`Rolled ${checkpointLabel(selected)} back to r${rev.revision} as a new revision.`);
      await load();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409 ? 'Reference changed since you opened it. Reload and try again.' : (e as Error).message);
    }
  };

  const setRetired = async (h: Head, retired: boolean) => {
    if (retired) {
      const ok = await confirmDialog({ title: `Retire ${checkpointLabel(h)} (${h.viewport})?`, message: 'Runs will no longer expect this page. The image and its history are kept, and it comes back by itself if a run captures it again.', confirmLabel: 'Retire' });
      if (!ok) return;
    }
    try {
      await api('/api/references/retirement', { body: { headIds: [h.id], retired } });
      setError(null);
      setNotice(retired ? `Retired ${checkpointLabel(h)} (${h.viewport}).` : `${checkpointLabel(h)} (${h.viewport}) is expected in runs again.`);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const togglePick = (rev: number) => setPick((cur) => {
    if (cur.includes(rev)) return cur.filter((x) => x !== rev);
    return [...cur, rev].slice(-2);
  });

  const compared = pick.length === 2 && revisions
    ? pick.map((n) => revisions.find((r) => r.revision === n)).filter((r): r is Revision => !!r)
    : null;

  const toggleGroup = (k: string) => setCollapsed((c) => {
    const n = new Set(c);
    if (n.has(k)) n.delete(k); else n.add(k);
    return n;
  });

  return (
    <div className="flex h-full min-h-0">
      <section className="flex min-w-0 flex-1 flex-col">
        <header className="space-y-2 border-b border-slate-200 p-3 dark:border-slate-800">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-semibold">Reference library</h2>
            <span className="text-xs text-muted">{plural(coverage.total, 'captured checkpoint')} · {coverage.withRef} with a reference · {coverage.missing} missing</span>
            <div className="ml-auto flex overflow-hidden rounded border border-slate-300 text-xs dark:border-slate-700">
              <button onClick={() => setView('thumbs')} className={`px-2 py-1 ${view === 'thumbs' ? 'bg-blue-600 text-white' : ''}`}>Thumbnails</button>
              <button onClick={() => setView('table')} className={`px-2 py-1 ${view === 'table' ? 'bg-blue-600 text-white' : ''}`}>Table</button>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <div className="relative">
              <span className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-muted"><Icon name="search" size={13} /></span>
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search scenario, checkpoint, viewport"
                aria-label="Search references" className="w-64 rounded border border-slate-300 bg-transparent py-1 pl-7 pr-2 dark:border-slate-700" />
            </div>
            <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project filter" className="rounded border border-slate-300 bg-transparent px-1.5 py-1 dark:border-slate-700 dark:bg-slate-900">
              <option value="">All projects</option>{projects.map((p) => <option key={p}>{p}</option>)}
            </select>
            <select value={viewport} onChange={(e) => setViewport(e.target.value)} aria-label="Viewport filter" className="rounded border border-slate-300 bg-transparent px-1.5 py-1 dark:border-slate-700 dark:bg-slate-900">
              <option value="">All viewports</option>{viewports.map((v) => <option key={v}>{v}</option>)}
            </select>
            <select value={browser} onChange={(e) => setBrowser(e.target.value)} aria-label="Browser filter" className="rounded border border-slate-300 bg-transparent px-1.5 py-1 dark:border-slate-700 dark:bg-slate-900">
              <option value="">All browsers</option>{browsers.map((b) => <option key={b}>{b}</option>)}
            </select>
            {branches.length > 0 && (
              <select value={branch} onChange={(e) => { setBranch(e.target.value); setSelectedId(null); }} aria-label="Branch" className="rounded border border-slate-300 bg-transparent px-1.5 py-1 dark:border-slate-700 dark:bg-slate-900">
                <option value="">Default branch</option>{branches.map((b) => <option key={b}>{b}</option>)}
              </select>
            )}
            <label className="flex items-center gap-1 px-1"><input type="checkbox" checked={missingOnly} onChange={(e) => setMissingOnly(e.target.checked)} />Missing only</label>
            <label className="ml-auto flex items-center gap-1.5 text-muted">Group by
              <select value={groupBy} onChange={(e) => setGroupBy(e.target.value as GroupBy)} aria-label="Group by" className="rounded border border-slate-300 bg-transparent px-1.5 py-1 dark:border-slate-700 dark:bg-slate-900">
                {GROUPS.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
              </select>
            </label>
          </div>
          {coverage.byViewport.length > 0 && (
            <div className="flex flex-wrap gap-2 text-[12px] text-muted">
              <span>Coverage by viewport:</span>
              {coverage.byViewport.map((c) => (
                <span key={c.v} className={`rounded px-1.5 py-0.5 ${c.ok === c.total ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200' : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200'}`}>
                  {c.v} {c.ok}/{c.total}
                </span>
              ))}
            </div>
          )}
        </header>

        {error && <p role="alert" className="mx-3 mt-2 flex justify-between rounded border border-red-300 bg-red-50 p-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-200"><span>{error}</span><button onClick={() => setError(null)} aria-label="Dismiss"><Icon name="close" size={13} /></button></p>}
        {notice && <p className="mx-3 mt-2 text-xs text-emerald-700 dark:text-emerald-300">{notice}</p>}

        <div className="min-h-0 flex-1 overflow-auto p-3">
          {heads === null && <p className="text-sm text-muted">Loading references…</p>}
          {heads?.length === 0 && <p className="text-sm text-muted">No references yet. Promote captures from the Review Queue to create baselines.</p>}
          {heads && heads.length > 0 && shown.length === 0 && <p className="text-sm text-muted">No references match these filters.</p>}
          {coverage.missing > 0 && (
            <section className="mb-4" aria-label="Missing reference coverage">
              <h3 className="mb-2 border-b border-slate-200 pb-1 text-xs font-semibold dark:border-slate-800">
                Captured in runs without a reference ({coverage.missing}) <span className="font-normal text-muted">· promote from the Review Queue to create one</span>
              </h3>
              <table className="w-full text-left text-xs">
                <thead className="text-[12px] uppercase text-muted">
                  <tr><th className="py-1 font-medium">Checkpoint</th><th className="font-medium">Project</th><th className="font-medium">Viewport</th><th className="font-medium">Browser</th><th className="font-medium">Captures</th><th className="font-medium">Last seen</th></tr>
                </thead>
                <tbody>
                  {coverage.missingRows.map((r) => (
                    <tr key={`${r.project_name}|${r.scenario_name}|${r.key}|${r.viewport}|${r.browser_key}`} className="border-t border-slate-200 dark:border-slate-800">
                      <td className="py-1.5 pr-2">{r.scenario_name} · {r.key}</td>
                      <td className="pr-2">{r.project_name}</td>
                      <td className="pr-2">{r.viewport}</td>
                      <td className="pr-2">{r.browser_key}</td>
                      <td className="pr-2">{r.captures}</td>
                      <td className="text-muted">{new Date(r.last_seen).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}

          {groups.map((g) => {
            const isCollapsed = collapsed.has(g.key);
            return (
              <div key={g.key} className="mb-4">
                {groupBy !== 'none' && (
                  <button onClick={() => toggleGroup(g.key)} aria-expanded={!isCollapsed}
                    className="mb-2 flex w-full items-center gap-2 border-b border-slate-200 pb-1 text-left text-xs font-semibold dark:border-slate-800">
                    <Icon name={isCollapsed ? 'chevronRight' : 'chevronDown'} size={13} />
                    <span className="flex-1">{g.key}</span>
                    <span className="font-normal text-muted">{g.items.length} · {g.items.filter((h) => h.current_revision === 0).length} missing</span>
                  </button>
                )}
                {!isCollapsed && view === 'thumbs' && (
                  <ul className="grid grid-cols-[repeat(auto-fill,minmax(190px,1fr))] gap-3">
                    {g.items.map((h) => (
                      <li key={h.id}>
                        <button onClick={() => setSelectedId(h.id)} aria-pressed={selectedId === h.id}
                          className={`w-full rounded-lg border p-2 text-left ${selectedId === h.id ? 'border-blue-500 ring-2 ring-blue-500/40' : 'border-slate-200 hover:border-slate-300 dark:border-slate-800'}`}>
                          <div className="checker flex aspect-[4/3] items-center justify-center overflow-hidden rounded border border-slate-200 dark:border-slate-700">
                            {h.current_sha256
                              ? <img src={thumbUrl(h.current_sha256, 320) ?? ''} alt="" loading="lazy" decoding="async" className="h-full w-full object-contain" />
                              : <span className="text-[12px] text-muted">no reference</span>}
                          </div>
                          <div className="mono mt-1.5 truncate text-xs font-medium" title={checkpointLabel(h)}>{h.key}</div>
                          <div className="truncate text-[12px] text-muted" title={h.scenario_name}>{h.scenario_name}</div>
                          <div className="flex items-center justify-between gap-2 text-[12px] text-muted">
                            <span className="min-w-0 truncate" title={h.browser_key}>{h.viewport}{browsers.length > 1 ? ` · ${h.browser_key}` : ''}</span>
                            <span className="mono shrink-0">{h.retired_at ? 'retired · ' : ''}r{h.current_revision}</span>
                          </div>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {!isCollapsed && view === 'table' && (
                  <table className="w-full text-left text-xs">
                    <thead className="text-[12px] uppercase text-muted">
                      <tr><th className="py-1 font-medium">Checkpoint</th><th className="font-medium">Project</th><th className="font-medium">Viewport</th><th className="font-medium">Browser</th><th className="font-medium">Revision</th><th className="font-medium">Updated</th></tr>
                    </thead>
                    <tbody>
                      {g.items.map((h) => (
                        <tr key={h.id} onClick={() => setSelectedId(h.id)}
                          className={`cursor-pointer border-t border-slate-200 dark:border-slate-800 ${selectedId === h.id ? 'bg-blue-50 dark:bg-slate-800' : 'hover:bg-slate-50 dark:hover:bg-slate-900'}`}>
                          <td className="py-1.5 pr-2"><button aria-pressed={selectedId === h.id} className="text-left">{checkpointLabel(h)}</button></td>
                          <td className="pr-2">{h.project_name}</td>
                          <td className="pr-2">{h.viewport}</td>
                          <td className="pr-2">{h.browser_key}</td>
                          <td className="mono pr-2">{h.current_revision === 0 ? <span className="text-amber-700 dark:text-amber-300">none</span> : `r${h.current_revision}`}{h.retired_at && <span className="text-muted"> retired</span>}</td>
                          <td className="text-muted">{new Date(h.updated_at).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {selected && (
        <aside className="flex w-[28rem] shrink-0 flex-col border-l border-slate-200 dark:border-slate-800">
          <div className="flex items-start justify-between gap-2 border-b border-slate-200 p-3 dark:border-slate-800">
            <div className="min-w-0">
              <h2 className="truncate text-sm font-semibold">{checkpointLabel(selected)}</h2>
              <p className="text-xs text-muted">{selected.project_name} · {selected.viewport} · {selected.browser_key}</p>
              <p className="mt-1 text-xs">{selected.current_revision === 0 ? <span className="text-amber-700 dark:text-amber-300">No reference yet</span> : <>Current: <span className="mono font-semibold">r{selected.current_revision}</span></>}</p>
              {selected.current_revision > 0 && (
                <p className="mt-1 text-xs">
                  {selected.retired_at && <span className="text-muted">Retired by {selected.retired_by} on {new Date(selected.retired_at).toLocaleDateString()}. </span>}
                  <button onClick={() => setRetired(selected, !selected.retired_at)} className="text-link">{selected.retired_at ? 'Expect it in runs again' : 'Retire this page'}</button>
                </p>
              )}
            </div>
            <button onClick={() => setSelectedId(null)} aria-label="Close details" className="text-muted"><Icon name="close" size={16} /></button>
          </div>
          <div className="min-h-0 flex-1 space-y-4 overflow-auto p-3 text-xs">
            <div className="checker flex max-h-72 items-center justify-center overflow-hidden rounded border border-slate-200 dark:border-slate-700">
              {selected.current_sha256
                ? <img src={artifactUrl(selected.current_sha256) ?? ''} alt={`current reference for ${checkpointLabel(selected)}`} className="max-h-72 object-contain" />
                : <span className="p-6 text-muted">No reference image</span>}
            </div>

            <section>
              <h3 className="mb-1 font-semibold">Compare revisions</h3>
              {compared ? (
                <div className="space-y-1">
                  {compared[0].sha256 === compared[1].sha256 && <p className="text-emerald-700 dark:text-emerald-300">These two revisions are the same image.</p>}
                  <div className="grid grid-cols-2 gap-2">
                    {compared.map((r) => (
                      <figure key={r.revision} className="min-w-0">
                        <figcaption className="mb-1 text-muted">r{r.revision} · {new Date(r.created_at).toLocaleDateString()}</figcaption>
                        <div className="checker overflow-hidden rounded border border-slate-200 dark:border-slate-700">
                          <img src={artifactUrl(r.sha256) ?? ''} alt={`revision r${r.revision}`} className="w-full object-contain" />
                        </div>
                      </figure>
                    ))}
                  </div>
                  <button onClick={() => setPick([])} className="text-link">Clear comparison</button>
                </div>
              ) : (
                <p className="text-muted">Tick two revisions below to compare them side by side.</p>
              )}
            </section>

            <section>
              <h3 className="mb-1 font-semibold">Revision history</h3>
              {revisions === null && <p className="text-muted">Loading history…</p>}
              {revisions?.length === 0 && <p className="text-muted">No revisions: this checkpoint has no reference yet.</p>}
              <ol className="space-y-2">
                {revisions?.map((r) => {
                  const isCurrent = r.revision === selected.current_revision;
                  return (
                    <li key={r.revision} className="flex gap-2 rounded-md border border-slate-200 p-2 dark:border-slate-800">
                      <input type="checkbox" className="mt-1" checked={pick.includes(r.revision)} onChange={() => togglePick(r.revision)} aria-label={`Compare r${r.revision}`} />
                      <img src={thumbUrl(r.sha256, 160) ?? ''} alt="" loading="lazy" className="h-14 w-20 shrink-0 rounded border border-slate-200 bg-white object-contain dark:border-slate-700" />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-semibold">r{r.revision}</span>
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 dark:bg-slate-800">{r.kind}{r.rolled_back_to ? ` to r${r.rolled_back_to}` : ''}</span>
                          {isCurrent && <span className="text-emerald-700 dark:text-emerald-300">current</span>}
                        </div>
                        <div className="text-slate-600 dark:text-slate-300">{r.reviewer} · {new Date(r.created_at).toLocaleString()}</div>
                        <div className="text-slate-600 dark:text-slate-300">{r.comment || <i className="text-muted">no comment</i>}</div>
                        <div className="mono mt-0.5 text-[11px] text-muted">sha {r.sha256.slice(0, 12)} · script {r.script_revision.slice(0, 10)}</div>
                        <div className="mt-1 flex gap-2">
                          {r.source_run_id && <button onClick={() => navigate(`/runs?id=${r.source_run_id}`)} className="text-link">source run</button>}
                          {!isCurrent && <button onClick={() => rollback(r)} className="text-link">restore as new revision</button>}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ol>
            </section>
          </div>
        </aside>
      )}
    </div>
  );
}
