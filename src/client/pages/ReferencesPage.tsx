import { useEffect, useMemo, useState } from 'react';
import { confirmDialog, promptDialog } from '../components/Dialogs';
import { plural } from '../lib/format';
import { api, ApiError, artifactUrl, thumbUrl } from '../lib/api';
import { useIsWide, usePersisted } from '../lib/prefs';
import { Icon } from '../components/Icon';
import { Button, Cell, Check, cx, EmptyState, Field, IconButton, Input, Loading, Notice, PageHeader, Popover, Row, Segmented, Select, Sheet, Table, Tag } from '../ui';

interface Head {
  /** '' is the default branch. */
  branch: string;
  id: string; viewport: string; browser_key: string; current_revision: number; current_sha256: string | null;
  /** The row of the scenario's table that this belongs to. Its name leads the key. */
  row_key: string;
  updated_at: string; retired_at: string | null; retired_by: string | null; key: string; scenario_id: string; scenario_name: string; project_name: string; project_id: string;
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
  const wide = useIsWide();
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

  const rename = async (h: Head) => {
    // A row's checkpoint is that of every other row too, so only the part behind the row is asked for.
    const own = h.row_key ? h.key.slice(h.row_key.length + 1) : h.key;
    const others = (heads ?? []).filter((x) => x.project_id === h.project_id && x.scenario_id === h.scenario_id && x.key === h.key).length - 1;
    const key = (await promptDialog({
      title: `Rename ${h.row_key ? `“${own}” in every row of ${h.scenario_name}` : checkpointLabel(h)}?`, label: 'New name', defaultValue: own, required: true, confirmLabel: 'Rename',
      message: `The scenario's script is changed to match, so runs keep using this reference. Its history is kept.${h.row_key ? ' The references of all rows are renamed.' : others > 0 ? ` This also renames its ${plural(others, 'other reference')} (other viewports, browsers or branches).` : ''}`,
    }))?.trim();
    if (!key || key === own) return;
    try {
      const r = await api<{ key: string; revision: number | null }>(`/api/references/${h.id}/rename`, { body: { key } });
      setError(null);
      setNotice(`Renamed ${checkpointLabel(h)} to ${r.key}.${r.revision ? ` The script was saved as revision ${r.revision}.` : ''}`);
      load();
    } catch (e) {
      setError((e as Error).message);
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

  const active = [project, viewport, browser, missingOnly && 'without a reference'].filter(Boolean);
  const clear = () => { setProject(''); setViewport(''); setBrowser(''); setMissingOnly(false); setSearch(''); };
  const pick1 = (label: string, value: string, set: (v: string) => void, all: string, options: string[]) => (
    <Field label={label}><Select value={value} onChange={(e) => set(e.target.value)}><option value="">{all}</option>{options.map((o) => <option key={o}>{o}</option>)}</Select></Field>
  );

  const details = selected && (
    <div className="space-y-5 p-4">
      <div className="space-y-1">
        {wide && <div className="flex items-start justify-between gap-2"><h2 className="min-w-0 break-words font-semibold">{checkpointLabel(selected)}</h2><IconButton icon="close" label="Close details" onClick={() => setSelectedId(null)} className="-mr-2 -mt-1.5" /></div>}
        <p className="text-sm text-muted">{selected.project_name} · {selected.viewport} · {selected.browser_key}</p>
        {selected.retired_at && <p className="text-sm text-muted">Retired by {selected.retired_by} on {new Date(selected.retired_at).toLocaleDateString()}.</p>}
      </div>
      <div className="checker flex max-h-80 items-center justify-center overflow-hidden rounded-md bg-surface">
        {selected.current_sha256
          ? <a href={artifactUrl(selected.current_sha256) ?? ''} target="_blank" rel="noreferrer" title="Open the full image"><img src={artifactUrl(selected.current_sha256) ?? ''} alt={`current reference for ${checkpointLabel(selected)}`} className="max-h-80 object-contain" /></a>
          : <span className="p-6 text-muted">No reference image yet</span>}
      </div>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void rename(selected)}>Rename</Button>
        {selected.current_revision > 0 && <Button size="sm" onClick={() => setRetired(selected, !selected.retired_at)}>{selected.retired_at ? 'Expect it in runs again' : 'Retire this page'}</Button>}
      </div>

      <section>
        <h3 className="font-semibold">History</h3>
        <p className="mb-2 text-sm text-muted">{compared ? 'Comparing two revisions.' : 'Tick two revisions to compare them.'}</p>
        {compared && (
          <div className="mb-3 space-y-2">
            {compared[0].sha256 === compared[1].sha256 && <Notice tone="ok">These two revisions are the same image.</Notice>}
            <div className="grid grid-cols-2 gap-2">
              {compared.map((r) => (
                <figure key={r.revision} className="min-w-0">
                  <figcaption className="mb-1 text-sm text-muted">r{r.revision} · {new Date(r.created_at).toLocaleDateString()}</figcaption>
                  <div className="checker overflow-hidden rounded bg-surface"><img src={artifactUrl(r.sha256) ?? ''} alt={`revision r${r.revision}`} className="w-full object-contain" /></div>
                </figure>
              ))}
            </div>
            <Button size="sm" variant="link" onClick={() => setPick([])}>Clear comparison</Button>
          </div>
        )}
        {revisions === null && <Loading what="the history" />}
        {revisions?.length === 0 && <p className="text-sm text-muted">None: this checkpoint has no reference yet.</p>}
        <ol className="divide-y divide-line">
          {revisions?.map((r) => {
            const isCurrent = r.revision === selected.current_revision;
            return (
              <li key={r.revision} className="flex gap-3 py-3">
                <input type="checkbox" className="mt-0.5 size-4 shrink-0" checked={pick.includes(r.revision)} onChange={() => togglePick(r.revision)} aria-label={`Compare r${r.revision}`} />
                <img src={thumbUrl(r.sha256, 160) ?? ''} alt="" loading="lazy" className="h-12 w-16 shrink-0 rounded border border-line object-contain" />
                <div className="min-w-0 flex-1 text-sm">
                  <div className="flex flex-wrap items-center gap-2"><span className="text-base font-medium">r{r.revision}</span>{isCurrent && <Tag tone="ok">current</Tag>}<span className="text-muted">{r.kind}{r.rolled_back_to ? ` to r${r.rolled_back_to}` : ''}</span></div>
                  <div className="text-muted">{r.reviewer} · {new Date(r.created_at).toLocaleString()}</div>
                  {r.comment && <div className="break-words">{r.comment}</div>}
                  <div className="-ml-1 flex flex-wrap" title={`image ${r.sha256.slice(0, 12)}, script ${r.script_revision.slice(0, 10)}`}>
                    {r.source_run_id && <Button size="sm" variant="link" onClick={() => navigate(`/runs?id=${r.source_run_id}`)}>Open its run</Button>}
                    {!isCurrent && <Button size="sm" variant="link" onClick={() => rollback(r)}>Restore as new revision</Button>}
                  </div>
                </div>
              </li>
            );
          })}
        </ol>
      </section>
    </div>
  );

  return (
    <div className="flex h-full min-h-0">
      <div className="min-w-0 flex-1 space-y-5 overflow-auto p-4 md:p-6">
        <PageHeader title="References" meta={<>{coverage.withRef} of {plural(coverage.total, 'captured checkpoint')} have a reference
          {coverage.missing > 0 && coverage.byViewport.map((c) => <span key={c.v}> · {c.v} {c.ok}/{c.total}</span>)}</>}
          actions={<Segmented label="Show as" value={view} onChange={setView} options={[{ id: 'thumbs', label: 'Thumbnails' }, { id: 'table', label: 'Table' }]} />}>
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1 basis-48 sm:max-w-xs">
              <Icon name="search" size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search references" aria-label="Search references" className="w-full pl-8" />
            </div>
            {branches.length > 0 && (
              <Select value={branch} onChange={(e) => { setBranch(e.target.value); setSelectedId(null); }} aria-label="Branch" className="max-w-48"><option value="">Default branch</option>{branches.map((b) => <option key={b}>{b}</option>)}</Select>
            )}
            <Popover icon="filter" label="Filter and group" className={cx(active.length > 0 && 'border-accent text-link')} panel={() => (
              <div className="w-60 space-y-3 p-3">
                {pick1('Project', project, setProject, 'All projects', projects)}
                {pick1('Viewport', viewport, setViewport, 'All viewports', viewports)}
                {pick1('Browser', browser, setBrowser, 'All browsers', browsers)}
                <Field label="Group by"><Select value={groupBy} onChange={(e) => setGroupBy(e.target.value as GroupBy)}>{GROUPS.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}</Select></Field>
                <Check checked={missingOnly} onChange={(e) => setMissingOnly(e.target.checked)} label="Only without a reference" />
              </div>
            )}>Filter</Popover>
            {active.length > 0 && <span className="text-sm">Only {active.join(', ')} <Button size="sm" variant="link" onClick={clear}>Clear filters</Button></span>}
          </div>
        </PageHeader>

        {error && <Notice tone="bad" onDismiss={() => setError(null)}>{error}</Notice>}
        {notice && <Notice tone="ok" role="status" onDismiss={() => setNotice(null)}>{notice}</Notice>}
        {heads === null && !error && <Loading what="references" />}
        {heads?.length === 0 && <EmptyState title="No references yet" action={<Button variant="primary" onClick={() => navigate('/review')}>Go to review</Button>}>Promote a capture to make it the image that future runs are compared with.</EmptyState>}
        {heads && heads.length > 0 && shown.length === 0 && <EmptyState title="No reference matches" action={<Button onClick={clear}>Clear filters</Button>}>Change the search or the filters.</EmptyState>}

        {coverage.missing > 0 && (
          <details aria-label="Missing reference coverage" className="rounded-lg bg-surface px-3 py-2">
            <summary>{plural(coverage.missing, 'captured checkpoint has', 'captured checkpoints have')} no reference</summary>
            <p className="mt-1 text-sm text-muted">Promote a capture on the Review page to create one.</p>
            <Table head={['Checkpoint', 'Project', 'Viewport', 'Captures', 'Last seen']} className="mt-1">
              {coverage.missingRows.map((r) => (
                <Row key={`${r.project_name}|${r.scenario_name}|${r.key}|${r.viewport}|${r.browser_key}`}>
                  <Cell>{r.scenario_name} · {r.key}</Cell><Cell label="Project">{r.project_name}</Cell><Cell label="Viewport" title={r.browser_key}>{r.viewport}</Cell>
                  <Cell label="Captures">{r.captures}</Cell><Cell label="Last seen" className="text-muted">{new Date(r.last_seen).toLocaleString()}</Cell>
                </Row>
              ))}
            </Table>
          </details>
        )}

        {groups.map((g) => {
          const isCollapsed = collapsed.has(g.key);
          return g.items.length > 0 && (
            <section key={g.key}>
              {groupBy !== 'none' && (
                <h2 className="mb-2"><button onClick={() => toggleGroup(g.key)} aria-expanded={!isCollapsed} className="ctl flex w-full items-center gap-1.5 text-left">
                  <Icon name={isCollapsed ? 'chevronRight' : 'chevronDown'} size={14} className="text-muted" /><span className="font-semibold">{g.key}</span><span className="text-sm text-muted">{g.items.length}</span>
                </button></h2>
              )}
              {!isCollapsed && view === 'thumbs' && (
                <ul className="grid grid-cols-[repeat(auto-fill,minmax(9.5rem,1fr))] gap-4 md:grid-cols-[repeat(auto-fill,minmax(12rem,1fr))]">
                  {g.items.map((h) => (
                    <li key={h.id}>
                      <button onClick={() => setSelectedId(h.id)} aria-pressed={selectedId === h.id} title={`${checkpointLabel(h)} · ${h.browser_key}`} className="group w-full rounded-md text-left">
                        <span className={cx('checker flex aspect-[4/3] items-center justify-center overflow-hidden rounded-md bg-surface ring-1 ring-line group-hover:ring-line-strong', selectedId === h.id && 'ring-2! ring-accent!')}>
                          {h.current_sha256
                            ? <img src={thumbUrl(h.current_sha256, 320) ?? ''} alt="" loading="lazy" decoding="async" className="h-full w-full object-contain" />
                            : <span className="text-sm text-muted">no reference</span>}
                        </span>
                        <span className="mt-1.5 block truncate font-medium">{h.key}</span>
                        <span className="block truncate text-sm text-muted">{h.scenario_name}</span>
                        <span className="flex justify-between gap-2 text-sm text-muted"><span className="truncate">{h.viewport}{browsers.length > 1 ? ` · ${h.browser_key}` : ''}</span><span className="shrink-0">{h.retired_at ? 'retired · ' : ''}r{h.current_revision}</span></span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {!isCollapsed && view === 'table' && (
                <Table head={['Checkpoint', 'Project', 'Viewport', 'Browser', 'Revision', 'Updated']}>
                  {g.items.map((h) => (
                    <Row key={h.id} onClick={() => setSelectedId(h.id)} className={cx('cursor-pointer', selectedId === h.id ? 'bg-selected' : 'hover:bg-hover')}>
                      <Cell><button aria-pressed={selectedId === h.id} className="text-left font-medium">{checkpointLabel(h)}</button></Cell>
                      <Cell label="Project" className="text-muted">{h.project_name}</Cell>
                      <Cell label="Viewport" className="text-muted">{h.viewport}</Cell>
                      <Cell label="Browser" className="text-muted">{h.browser_key}</Cell>
                      <Cell label="Revision">{h.current_revision === 0 ? <span className="text-warn">none</span> : `r${h.current_revision}`}{h.retired_at && <span className="text-muted"> retired</span>}</Cell>
                      <Cell label="Updated" className="text-muted">{new Date(h.updated_at).toLocaleString()}</Cell>
                    </Row>
                  ))}
                </Table>
              )}
            </section>
          );
        })}
      </div>

      {selected && (wide ? <aside aria-label="Reference details" className="w-[26rem] shrink-0 overflow-auto border-l border-line">{details}</aside>
        : <Sheet title={checkpointLabel(selected)} onClose={() => setSelectedId(null)}>{details}</Sheet>)}
    </div>
  );
}
