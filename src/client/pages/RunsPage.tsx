import { useCallback, useEffect, useState } from 'react';
import type { FailureCause } from '../../shared/causes';
import { isFailed, isTerminal } from '../../shared/execution';
import type { TraceEvent } from '../../shared/explanation';
import { confirmDialog } from '../components/Dialogs';
import { WhatToDo } from '../components/FailureAdvice';
import { RunLog } from '../components/RunLog';
import { Timeline } from '../components/Timeline';
import { api, artifactUrl, thumbUrl } from '../lib/api';
import { ago, itemName, outcomeText, plural, type RunOutcome } from '../lib/format';
import { useLiveRun, type LiveItem } from '../lib/liveRun';
import { useIsPhone, useIsWide, useTitle } from '../lib/prefs';
import { Button, Card, Cell, cx, EmptyState, Loading, Notice, PageHeader, ResultBar, Row, Select, StatusBadge, Table, statusLabel } from '../ui';

interface RunRow extends RunOutcome {
  id: string; project_name: string; environment: string; status: string; cancel_requested: boolean;
  created_at: string; started_at: string | null; finished_at: string | null; item_total: number; item_finished: number;
  branch: string | null; commit_sha: string | null; baseline_branch: string; replaced_by: string | null;
}
interface RunItem {
  id: string; scenario_id: string; scenario_name: string; row_key: string; viewport: string; status: string; phase: string | null; current_step: string | null; attempts: number; error: string | null; retry: number; superseded: boolean;
  capture_count: number; failure_sha256: string | null; diagnostics: { events?: TraceEvent[]; failedAt?: { step?: string; line?: number; source?: string }; consoleErrors?: string[]; failedRequests?: string[]; pageHttpErrors?: string[]; pageErrors?: string[]; browserVersion?: string };
}
interface AsideCapture { captureId: string; scenario: string; key: string; viewport: string; status: string; reason: string; until: string }
interface MissingReference { headId: string; scenario: string; key: string; viewport: string }
interface RunDetail extends RunRow { project_id: string; items: RunItem[]; causes: FailureCause[]; captureCounts: Record<string, number>; base_url: string; requested_by: string;
  repository: string | null; build_url: string | null; pull_request: { number: number; url?: string } | null; status_reported: string | null; status_error: string | null; base_commits: string[] | null }

/** The runs next to the open one. On a phone, one or the other. */
export function RunsPage({ navigate, runId, projectId }: { navigate: (to: string) => void; runId: string | null; /** Show only the runs of this project. */ projectId: string | null }) {
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  // Without the names there is no filter; the list below reports a server that does not answer.
  useEffect(() => { api<{ id: string; name: string }[]>('/api/projects').then(setProjects).catch(() => undefined); }, []);
  const go = (id: string | null, project = projectId) => { const q = new URLSearchParams({ ...(project ? { project } : {}), ...(id ? { id } : {}) }).toString(); navigate(`/runs${q && `?${q}`}`); };
  const [runs, setRuns] = useState<RunRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const tick = () => api<RunRow[]>(`/api/runs${projectId ? `?projectId=${projectId}` : ''}`).then((r) => { if (alive) { setRuns(r); setError(null); } }).catch((e) => alive && setError(e.message));
    setRuns(null);
    void tick();
    const t = setInterval(tick, 2000);
    return () => { alive = false; clearInterval(t); };
  }, [projectId]);

  const phone = useIsPhone();
  const wide = useIsWide();
  // With no run chosen, show the newest one rather than an empty pane.
  const shownId = runId ?? (phone ? null : runs?.[0]?.id ?? null);

  const list = (
    <section aria-label="Runs" className={cx('flex flex-col bg-canvas', phone ? 'w-full' : wide ? 'w-80 shrink-0 border-r border-line' : 'w-60 shrink-0 border-r border-line')}>
      <h2 className="px-4 py-3 font-semibold">Runs</h2>
      {(projects.length > 1 || projectId) && (
        <div className="px-3 pb-2"><Select aria-label="Project" value={projectId ?? ''} onChange={(e) => go(null, e.target.value || null)} className="w-full">
          <option value="">All projects</option>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </Select></div>
      )}
      {error && <Notice tone="bad" className="mx-3 mb-2">The list could not be updated: {error}</Notice>}
      <div className="min-h-0 flex-1 overflow-auto px-2 pb-2">
        {!runs && !error && <Loading />}
        <ul className="space-y-0.5">
          {runs?.map((r) => (
            <li key={r.id}>
              <button onClick={() => go(r.id)} aria-current={shownId === r.id || undefined} className={cx('w-full rounded-md px-2.5 py-2 text-left', shownId === r.id ? 'bg-selected' : 'hover:bg-hover')}>
                <span className="flex items-center justify-between gap-2"><span className="truncate font-medium">{r.project_name}</span><StatusBadge status={r.outcome} /></span>
                <span className="block truncate text-sm text-muted">{r.environment} · <span title={new Date(r.created_at).toLocaleString()}>{ago(r.created_at)}</span>{r.item_finished < r.item_total && ` · ${r.item_finished}/${r.item_total}`}</span>
                {outcomeText(r) && <span className="block truncate text-sm text-muted">{outcomeText(r)}</span>}
                {(r.branch || r.commit_sha) && <span className="block truncate text-sm text-muted">{[r.branch, r.commit_sha?.slice(0, 8)].filter(Boolean).join(' · ')}</span>}
              </button>
            </li>
          ))}
        </ul>
        {phone && runs?.length === 0 && <NoRuns navigate={navigate} />}
      </div>
    </section>
  );
  if (phone && !shownId) return <div className="flex h-full">{list}</div>;
  return (
    <div className="flex h-full">
      {!phone && list}
      <section aria-label="Run" className="min-w-0 flex-1 overflow-auto p-4 md:p-6">
        {phone && <Button size="sm" variant="ghost" icon="chevronLeft" onClick={() => go(null)} className="-ml-2 mb-2">Runs</Button>}
        {shownId ? <RunDetailView key={shownId} runId={shownId} navigate={navigate} /> : runs && <NoRuns navigate={navigate} />}
      </section>
    </div>
  );
}

const NoRuns = ({ navigate }: { navigate: (to: string) => void }) => (
  <EmptyState title="No runs yet" action={<Button variant="primary" onClick={() => navigate('/projects')}>Go to projects</Button>}>Start a run from a project. Its progress and results appear here.</EmptyState>
);

function RunDetailView({ runId, navigate }: { runId: string; navigate: (to: string) => void }) {
  const [run, setRun] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [every, setEvery] = useState(false);
  useEffect(() => {
    let alive = true;
    const tick = () => api<RunDetail>(`/api/runs/${runId}`).then((r) => alive && setRun(r)).catch((e) => alive && setError(e.message));
    void tick();
    const t = setInterval(() => { if (run?.status !== 'completed' && run?.status !== 'cancelled') void tick(); }, 1500);
    return () => { alive = false; clearInterval(t); };
  }, [runId, run?.status]);

  useTitle(1, run && `${run.project_name}, ${run.environment}`);
  const live = useLiveRun(runId, !run || run.status === 'queued' || run.status === 'running');
  const now = new Map((live.run?.items ?? []).map((i) => [i.id, i]));

  // Approved pages this run should have captured. Asked for once the run is over; the server decides.
  const [missing, setMissing] = useState<MissingReference[]>([]);
  const [aside, setAside] = useState<AsideCapture[]>([]);
  const [retireError, setRetireError] = useState<string | null>(null);
  const loadMissing = useCallback(() => api<{ missingReferences?: MissingReference[]; setAside?: AsideCapture[] }>(`/api/runs/${runId}/verdict`)
    .then((v) => { setMissing(v.missingReferences ?? []); setAside(v.setAside ?? []); }).catch((e: Error) => setRetireError(e.message)), [runId]);
  const over = run?.id === runId && (run.status === 'completed' || run.status === 'cancelled');
  useEffect(() => { setMissing([]); setAside([]); setRetireError(null); if (over) void loadMissing(); }, [over, loadMissing]);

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

  if (!run) return error ? <Notice tone="bad">This run could not be loaded: {error}</Notice> : <Loading what="the run" />;
  const active = run.status === 'queued' || run.status === 'running';
  // In the order in which they ask for attention.
  const counts = Object.entries(run.captureCounts).sort(([a], [b]) => RESULTS.indexOf(a) - RESULTS.indexOf(b));
  const errorPages = run.items.filter((i) => !i.superseded && i.diagnostics?.pageHttpErrors?.length).length;
  /** Captures without a reference: the first run of a page. */
  const newShots = run.captureCounts.missing_reference ?? 0;
  const counted = run.items.filter((i) => !i.superseded);
  const earlier = run.items.filter((i) => i.superseded);
  const finished = counted.filter((i) => isTerminal(i.status)).length;
  const total = counted.length;
  const pct = total ? Math.round((finished / total) * 100) : 0;
  // What went wrong comes first. In a long list, what is running would otherwise be out of sight.
  const long = counted.length > LONG;
  const rank = (i: RunItem) => (isFailed(i.status) ? 0 : i.diagnostics?.pageHttpErrors?.length || (i.status === 'done' && i.capture_count === 0) ? 1 : long && i.status === 'running' ? 2 : 3);
  const items = [...counted].sort((a, b) => rank(a) - rank(b));
  const cancel = async () => {
    if (!(await confirmDialog({ title: 'Cancel this run?', message: 'Running browsers are terminated. Captures already taken are kept.', confirmLabel: 'Cancel run', cancelLabel: 'Keep running', danger: true }))) return;
    api(`/api/runs/${run.id}/cancel`, { body: {} }).then(() => setError(null)).catch((e: Error) => setError(e.message));
  };
  const canRetry = run.status === 'completed' && (counted.some((i) => isFailed(i.status)) || (run.captureCounts.unstable ?? 0) > aside.filter((a) => a.status === 'unstable').length);
  const retry = async () => {
    setRetrying(true);
    try {
      await api(`/api/runs/${run.id}/retry`, { body: {} });
      setError(null);
      setRun(await api<RunDetail>(`/api/runs/${run.id}`));
    } catch (e) { setError((e as Error).message); } finally { setRetrying(false); }
  };
  const reviewNew = run.status === 'completed' && newShots > 0;

  return (
    <div className="mx-auto max-w-5xl space-y-5">
      {/* Read out when a run that is open finishes. */}
      <p role="status" className="sr-only">{run.status === 'completed' ? `Run finished: ${statusLabel(run.outcome)}` : `Run ${statusLabel(run.status)}`}</p>
      <PageHeader title={<a href={`#/projects?id=${run.project_id}`} title="Open the project" className="hover:underline">{run.project_name}</a>}
        meta={<><span className="break-all">{run.environment} ({run.base_url})</span> · started by {run.requested_by} · {new Date(run.created_at).toLocaleString()}
          {(run.branch || run.commit_sha || run.build_url || run.pull_request) && (
            <span className="block">{[run.repository, run.branch, run.commit_sha?.slice(0, 8)].filter(Boolean).join(' · ')}{run.build_url && <> <a href={run.build_url} target="_blank" rel="noreferrer" className="text-link hover:underline">CI build</a></>}
              {run.pull_request && <> · {run.pull_request.url ? <a href={run.pull_request.url} target="_blank" rel="noreferrer" className="text-link hover:underline">pull request {run.pull_request.number}</a> : `pull request ${run.pull_request.number}`}</>}</span>
          )}</>}
        actions={(
          <>
            {active && <Button variant="danger-quiet" disabled={run.cancel_requested} onClick={cancel}>{run.cancel_requested ? 'Cancelling…' : 'Cancel run'}</Button>}
            {canRetry && <Button variant={counts.length ? 'secondary' : 'primary'} disabled={retrying} onClick={retry} title="Repeats the scenario runs that failed or never settled, not those that changed">Retry failed</Button>}
            {counts.length > 0 && <Button variant={reviewNew || active ? 'secondary' : 'primary'} onClick={() => navigate(`/review?runId=${run.id}`)}>Open in review</Button>}
            {reviewNew && <Button variant="primary" onClick={() => navigate(`/review?runId=${run.id}&new=1`)}>Review {plural(newShots, 'new screenshot')}</Button>}
          </>
        )} />

      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <StatusBadge status={run.outcome} />
          <span className="text-muted">{finished} of {plural(total, 'item')} finished</span>
          {counts.length === 0 && <span className="text-muted">{active ? 'No captures yet' : 'This run recorded no captures'}</span>}
        </div>
        {counts.length > 0 && <ResultBar counts={counts} />}
        {active && (
          <div className="h-1.5 overflow-hidden rounded-full bg-hover" role="progressbar" aria-label="Progress" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
            <div className="h-full rounded-full bg-accent transition-[width] duration-500" style={{ width: `${pct}%` }} />
          </div>
        )}
      </Card>

      {error && <Notice tone="bad" onDismiss={() => setError(null)}>{error}</Notice>}
      {retireError && <Notice tone="bad" onDismiss={() => setRetireError(null)}>{retireError}</Notice>}
      {run.replaced_by && <Notice tone="info">Replaced by <a href={`#/runs?id=${run.replaced_by}`} className="text-link underline">a run for a newer commit</a> of this branch, so it has no result.</Notice>}
      {run.baseline_branch && !run.base_commits && <Notice tone="warn">The merge base of this branch is unknown, so it is compared with the default branch as it is now. Changes merged by others may show up here.</Notice>}
      {run.status_error && <Notice tone="warn">The commit status could not be sent: {run.status_error}</Notice>}
      {errorPages > 0 && <Notice tone="warn" role="status">{plural(errorPages, 'item')} opened an error page, such as “not found”. See the details below before approving.</Notice>}
      {missing.length > 0 && (
        <section aria-label="Pages not captured">
          <Notice tone="warn" className="items-start" action={missing.length > 1 && <Button size="sm" onClick={() => retire(missing)} className="text-fg">Retire all {missing.length}</Button>}>
            <b>Incomplete: {plural(missing.length, 'approved page was', 'approved pages were')} not captured.</b> If a capture step or screen size was removed by mistake, put it back. If the page is gone on purpose, retire it.
          </Notice>
          <ul className="max-h-60 overflow-auto px-3">
            {missing.map((m) => (
              <li key={m.headId} className="flex items-center justify-between gap-3 border-b border-line py-1 last:border-b-0">
                <span>{m.scenario} <span className="text-muted">/ {m.key} · {m.viewport}</span></span>
                <Button size="sm" variant="ghost" onClick={() => retire([m])} aria-label={`Retire ${m.scenario} ${m.key} ${m.viewport}`}>Retire</Button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {aside.length > 0 && (
        <section aria-label="Set aside">
          <Notice tone="info">{plural(aside.length, 'capture does', 'captures do')} not count in this run, because the checkpoint was set aside.</Notice>
          <ul className="max-h-60 overflow-auto px-3">
            {aside.map((a) => (
              <li key={a.captureId} className="flex flex-wrap items-center gap-x-3 border-b border-line py-1 last:border-b-0">
                <a href={`#/review?${new URLSearchParams({ runId, capture: a.captureId })}`} className="text-link hover:underline">{a.scenario} / {a.key} · {a.viewport}</a>
                <StatusBadge status={a.status} /><span className="text-sm text-muted">until {a.until}: {a.reason}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <Causes causes={run.causes} items={counted} projectId={run.project_id} />

      {/* Next to the list of runs a small tablet has no room for every column; the number of captures matters least. */}
      <Table head={['Scenario', 'Viewport', 'Status', 'Captures', 'Details']} className="md:max-lg:[&_:is(td,th):nth-child(4)]:hidden">
        {(long && !every ? items.slice(0, LONG) : items).map((i) => <ItemRow key={i.id} i={i} now={now.get(i.id)} projectId={run.project_id} advised={run.causes.some((c) => c.items.length > 1 && c.items.includes(i.id))} />)}
      </Table>
      {long && !every && <Button onClick={() => setEvery(true)}>Show all {items.length} scenario runs</Button>}
      <RunLog lines={live.lines} connection={active ? live.connection : null} names={new Map(run.items.map((i) => [i.id, `${itemName(i)} ${i.viewport}`]))} />
      {earlier.length > 0 && (
        <details>
          <summary className="font-medium">Before the retry: {plural(earlier.length, 'scenario run')}</summary>
          <p className="my-2 text-sm text-muted">Kept to look into, but no longer counted. <a href={`#/review?${new URLSearchParams({ runId, before: 'retry' })}`} className="text-link hover:underline">Open their captures</a></p>
          <Table head={['Scenario', 'Viewport', 'Status', 'Captures', 'Details']}>{earlier.map((i) => <ItemRow key={i.id} i={i} projectId={run.project_id} advised />)}</Table>
        </details>
      )}
    </div>
  );
}

/** Scenario runs shown at once, before the rest is asked for. */
const LONG = 50;

const RESULTS = ['script_failure', 'infra_failure', 'unstable', 'visual_change', 'missing_reference', 'passed'];

const CAUSE: Record<FailureCause['kind'], string> = { http: 'The server answered with an error page', request: 'The same request failed', exception: 'The same error in the page', error: 'The same message' };

/** Failures sorted by what they have in common. Shown when that says more than the table below. */
function Causes({ causes, items, projectId }: { causes: FailureCause[]; items: RunItem[]; projectId: string }) {
  const together = causes.filter((c) => c.items.length > 1);
  const alone = causes.length - together.length;
  const byId = new Map(items.map((i) => [i.id, i]));
  if (!together.length) return null;
  return (
    <section aria-label="Failures by cause" className="space-y-1">
      <h2 className="text-lg font-semibold">Failures by cause</h2>
      <ul>
        {together.map((c) => (
          <li key={c.key} className="border-b border-line py-2 last:border-b-0">
            <div><b className="font-semibold">{plural(c.items.length, 'scenario run')}</b> <span className="text-muted">· {CAUSE[c.kind]}</span></div>
            <div className="mono break-words text-bad">{c.text}</div>
            <WhatToDo error={c.text} projectId={projectId} />
            <div className="flex flex-wrap gap-x-4 text-sm">
              {c.items.slice(0, 12).map((id) => <a key={id} href={`#/diagnostics?item=${id}`} className="py-1 text-link hover:underline">{byId.has(id) && itemName(byId.get(id)!)} · {byId.get(id)?.viewport}</a>)}
              {c.items.length > 12 && <span className="py-1 text-muted">and {c.items.length - 12} more</span>}
            </div>
          </li>
        ))}
      </ul>
      {alone > 0 && <p className="text-sm text-muted">{plural(alone, 'other failure')} with a cause of {alone === 1 ? 'its' : 'their'} own.</p>}
    </section>
  );
}

function ItemRow({ i, now, projectId, advised }: { i: RunItem; /** Newer than `i` while the run is followed. */ now?: LiveItem; projectId: string; /** The advice stands above, with the cause. */ advised?: boolean }) {
  const at = i.status === 'running' ? { state: (now?.status === 'running' ? now.phase : null) ?? i.phase ?? 'preparing', step: (now ? now.step : i.current_step) } : null;
  const d = i.diagnostics ?? {};
  const log = [
    ...(d.pageErrors ?? []).map((e) => `page error: ${e}`), ...(d.consoleErrors ?? []).map((e) => `console: ${e}`), ...(d.failedRequests ?? []).map((e) => `request: ${e}`),
  ];
  return (
    <Row>
      <Cell className="font-medium md:min-w-28">{i.scenario_name}{i.row_key && <span className="block break-words font-normal text-muted">{i.row_key}</span>}</Cell>
      <Cell label="Viewport" className="text-muted">{i.viewport}</Cell>
      <Cell><StatusBadge status={at?.state ?? i.status} />{i.retry > 0 && !i.superseded && <span className="block text-sm text-muted">{i.status === 'done' ? `finished on retry ${i.retry}` : `retry ${i.retry}`}</span>}</Cell>
      <Cell label="Captures">{i.capture_count}</Cell>
      <Cell className="text-sm md:min-w-28 lg:w-1/2">
        {at?.step && <div className="break-words text-muted">In step {at.step}</div>}
        {i.error && <div className={cx('break-words', isTerminal(i.status) ? 'text-bad' : 'text-warn')}>{i.error}</div>}
        {isFailed(i.status) && i.attempts === 0 && <div className="text-muted">Not started, because the site could not be reached.</div>}
        {isFailed(i.status) && !advised && <WhatToDo error={i.error} projectId={projectId} scenarioId={i.scenario_id} />}
        {isFailed(i.status) && d.failedAt && (
          <div className="break-words text-muted">
            {d.failedAt.step && <>In step {d.failedAt.step}. </>}
            {d.failedAt.line && <>Line {d.failedAt.line}{d.failedAt.source && <>: <code className="mono">{d.failedAt.source}</code></>}</>}
          </div>
        )}
        {i.failure_sha256 && (
          <a href={artifactUrl(i.failure_sha256)!} target="_blank" rel="noreferrer" className="my-1 block w-fit text-link hover:underline">
            <img src={thumbUrl(i.failure_sha256, 384)!} alt="" className="checker max-h-40 max-w-full rounded border border-line" />The page when it failed<span className="sr-only">, {itemName(i)}, {i.viewport}</span>
          </a>
        )}
        {i.status === 'done' && i.capture_count === 0 && <div className="text-warn">Finished without capturing anything. Add a checkpoint step to the scenario.</div>}
        {d.pageHttpErrors?.map((e, k) => <div key={k} className="break-words text-warn">The server answered with an error page: {e}. Check the address before approving this screenshot.</div>)}
        {i.attempts > 1 && <div className="text-muted">{i.attempts} attempts</div>}
        {/* One line while there is nothing to say; what is opened takes the full width under it. */}
        <div className="-my-1 flex flex-wrap items-center gap-x-4 [&>details[open]]:basis-full">
        {isTerminal(i.status) && <a href={`#/diagnostics?item=${i.id}`} className="block w-fit py-1 text-link hover:underline">Diagnostics<span className="sr-only"> of {itemName(i)}, {i.viewport}</span></a>}
        {!!d.events?.length && <details><summary className="text-muted">Timeline</summary><Timeline events={d.events} className="mt-1" /></details>}
        {log.length > 0 && (
          <details>
            <summary className="text-muted">{plural(log.length, 'message')} from the page</summary>
            <ul className="mono mt-1 max-h-48 space-y-1 overflow-auto">{log.slice(0, 30).map((l, k) => <li key={k} className="break-words">{l}</li>)}{log.length > 30 && <li>and {log.length - 30} more</li>}</ul>
          </details>
        )}
        </div>
      </Cell>
    </Row>
  );
}
