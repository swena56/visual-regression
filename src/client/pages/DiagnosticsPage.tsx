import { useEffect, useState, type ReactNode } from 'react';
import type { Advice, ConsoleEntry, NetworkEntry, TraceEvent } from '../../shared/explanation';
import type { RunEvent } from '../../shared/execution';
import { WhatToDo } from '../components/FailureAdvice';
import { AdviceList } from '../components/AdviceList';
import { Timeline } from '../components/Timeline';
import { api, artifactUrl, thumbUrl } from '../lib/api';
import { itemName, plural } from '../lib/format';
import { useTitle } from '../lib/prefs';
import { Button, Cell, Check, cx, Loading, Notice, PageHeader, Row, StatusBadge, Table } from '../ui';

interface File { id: string; capture_id: string | null; kind: 'step' | 'dom' | 'frame_before' | 'frame_after' | 'frame_diff'; name: string; at_ms: number | null; sha256: string; expires_at: string }
interface Capture {
  id: string; key: string; status: string; current_sha256: string | null; duration_ms: number | null;
  stability: { attempts?: number; reason?: string; advice?: Advice[]; fontsFailed?: string[]; pairs?: { dimensionsMatch: boolean; mismatchPct: number }[] };
}
interface Diagnostics {
  events?: TraceEvent[]; failedAt?: { step?: string; line?: number; source?: string }; console?: ConsoleEntry[]; network?: NetworkEntry[]; pageErrors?: string[];
  consoleErrors?: string[]; failedRequests?: string[]; logs?: string[]; environment?: Record<string, string | number | null>; browserVersion?: string; phases?: Record<string, number>; start?: Record<string, number>; partial?: boolean;
}
interface Item {
  id: string; run_id: string; scenario_id: string; project_id: string; project_name: string; scenario_name: string; row_key: string; viewport: string; state: string; failed: boolean; error: string | null; attempts: number;
  environment: string; base_url: string; repository: string | null; branch: string | null; commit_sha: string | null; build_url: string | null; pull_request: { number: number; url?: string } | null;
  started_at: string | null; finished_at: string | null; failure_sha256: string | null; resources: { peakMemoryMb: number; cpuMs: number } | null;
  diagnostics: Diagnostics; files: File[]; history: RunEvent[]; captures: Capture[];
  lastGood: { runId: string; itemId: string; finishedAt: string; seconds: number; differences: string[] } | null;
}

const Section = ({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) => (
  <section aria-label={title} className="space-y-2"><h2 className="text-lg font-semibold">{title}</h2>{hint && <p className="max-w-3xl text-sm text-muted">{hint}</p>}{children}</section>
);
const PHASES: Record<string, string> = { preparing: 'preparing', executing: 'running the script', stabilizing: 'waiting for a steady page', comparing: 'comparing', finalizing: 'saving' };
const START: Record<string, string> = { turn: 'waiting for another scenario to start', process: 'process', script: 'script', browser: 'browser', page: 'page', testData: 'test data' };
const FRAMES: [File['kind'], string][] = [['frame_before', 'Earlier frame'], ['frame_after', 'Later frame'], ['frame_diff', 'What differs']];
const ENVIRONMENT: Record<string, string> = { browser: 'Browser', platform: 'System', fonts: 'Fonts (fingerprint)', width: 'Width', height: 'Height', pixelRatio: 'Pixel ratio', timezone: 'Time zone', locale: 'Locale', frozenTime: 'Fixed clock', randomSeed: 'Random seed' };

const Picture = ({ sha, caption }: { sha: string; caption: string }) => (
  <a href={artifactUrl(sha)!} target="_blank" rel="noreferrer" className="block text-sm text-link hover:underline">
    <img src={thumbUrl(sha, 384)!} alt="" loading="lazy" className="checker max-h-56 max-w-full rounded border border-line" />{caption}
  </a>
);

/** Everything known about one scenario run on one page: why it ended as it did, what the page did, and what is different from last time. */
export function DiagnosticsPage({ itemId, navigate }: { itemId: string; navigate: (to: string) => void }) {
  const [item, setItem] = useState<Item | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [problemsOnly, setProblemsOnly] = useState(true);
  useEffect(() => {
    let alive = true;
    setItem(null);
    api<Item>(`/api/run-items/${itemId}/diagnostics`).then((r) => alive && setItem(r)).catch((e: Error) => alive && setError(e.message));
    return () => { alive = false; };
  }, [itemId]);
  useTitle(1, item && `${itemName(item)}, ${item.viewport}`);
  if (!item) return error ? <Notice tone="bad" className="m-4">These diagnostics could not be loaded: {error}</Notice> : <Loading what="the diagnostics" />;

  const d = item.diagnostics ?? {};
  const steps = item.files.filter((f) => f.kind === 'step');
  const doms = item.files.filter((f) => f.kind === 'dom');
  const unstable = item.captures.filter((c) => c.status === 'unstable');
  const bad = (n: NetworkEntry) => !!n.error || (n.status !== null && n.status >= 400);
  const requests = (d.network ?? []).filter((n) => !problemsOnly || bad(n));
  const messages = (d.console ?? []).filter((c) => !problemsOnly || ['error', 'warn', 'warning'].includes(c.type));
  const phases = Object.entries(d.phases ?? {});
  const start = Object.entries(d.start ?? {});
  const expires = item.files.map((f) => f.expires_at).sort()[0];
  const seconds = item.started_at && item.finished_at ? (Date.parse(item.finished_at) - Date.parse(item.started_at)) / 1000 : null;

  return (
    <div className="h-full overflow-auto p-4 md:p-6">
      <div className="mx-auto max-w-5xl space-y-8">
        <PageHeader title={<>{itemName(item)} <span className="font-normal text-muted">{item.viewport}</span></>}
          meta={<>{item.project_name} · <span className="break-all">{item.environment} ({item.base_url})</span>
            <span className="block">{[item.repository, item.branch, item.commit_sha?.slice(0, 8)].filter(Boolean).join(' · ')}
              {item.pull_request && <> · {item.pull_request.url ? <a href={item.pull_request.url} target="_blank" rel="noreferrer" className="text-link hover:underline">pull request {item.pull_request.number}</a> : `pull request ${item.pull_request.number}`}</>}
              {item.build_url && <> · <a href={item.build_url} target="_blank" rel="noreferrer" className="text-link hover:underline">CI build</a></>}</span></>}
          actions={<>
            <a href={`/api/run-items/${item.id}/trace`} download className="py-1 text-sm text-link hover:underline" title="Opens in ui.perfetto.dev or chrome://tracing">Download trace</a>
            <Button onClick={() => navigate(`/projects?id=${item.project_id}&scenario=${item.scenario_id}`)}>Open the scenario</Button>
            <Button onClick={() => navigate(`/runs?id=${item.run_id}`)}>Back to the run</Button></>} />

        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1"><StatusBadge status={item.state} className="text-base" />
            <span className="text-muted">{[seconds !== null && `${seconds.toFixed(1)} s`, plural(item.attempts, 'attempt'), item.resources && `${item.resources.peakMemoryMb} MB of memory at most`, item.resources && `${(item.resources.cpuMs / 1000).toFixed(1)} s of processor time`].filter(Boolean).join(' · ')}</span></div>
          {item.error && <Notice tone="bad">{item.error}
            {d.failedAt && <span className="block">{d.failedAt.step && <>In step {d.failedAt.step}. </>}{d.failedAt.line && <>Line {d.failedAt.line}{d.failedAt.source && <>: <code className="mono">{d.failedAt.source}</code></>}</>}</span>}</Notice>}
          {item.failed && <WhatToDo error={item.error} projectId={item.project_id} scenarioId={item.scenario_id} />}
          {d.partial && <Notice tone="info">The script process was stopped before it could report. This is what it sent until then.</Notice>}
        </div>

        <Section title="Compared with the last good run">
          {!item.lastGood ? <p className="text-sm text-muted">This scenario has not worked before at this screen size and environment.</p> : (
            <div className="text-sm">
              <p><a href={`#/diagnostics?item=${item.lastGood.itemId}`} className="inline-block py-1 text-link hover:underline">It worked on {new Date(item.lastGood.finishedAt).toLocaleString()}</a>, in {item.lastGood.seconds.toFixed(1)} s.</p>
              {item.lastGood.differences.length ? <><p className="mt-1">Different this time:</p><ul className="list-disc pl-5">{item.lastGood.differences.map((x) => <li key={x} className="break-words">{x}</li>)}</ul></>
                : <p className="mt-1">The script, the commit, the address and the browser are the same, as far as this server knows. Look at the application and its data.</p>}
            </div>
          )}
        </Section>

        {(item.failure_sha256 || steps.length > 0) && (
          <Section title="What the page looked like" hint={steps.length > 0 ? 'Each picture is from just before its step. Password fields and masked elements are covered.' : undefined}>
            <div className="flex gap-3 overflow-x-auto pb-2" tabIndex={0} role="group" aria-label="Pictures of the page">
              {steps.map((f) => <div key={f.id} className="w-56 shrink-0"><Picture sha={f.sha256} caption={`${((f.at_ms ?? 0) / 1000).toFixed(1)} s · ${f.name}`} /></div>)}
              {item.failure_sha256 && <div className="w-56 shrink-0"><Picture sha={item.failure_sha256} caption="When it failed" /></div>}
            </div>
          </Section>
        )}

        {unstable.length > 0 && (
          <Section title="Pages that did not settle" hint="These screenshots were not compared and cannot become references.">
            {unstable.map((c) => (
              <div key={c.id} className="space-y-2 border-b border-line pb-4 last:border-b-0">
                <h3 className="font-medium"><a href={`#/review?${new URLSearchParams({ runId: item.run_id, capture: c.id })}`} className="text-link hover:underline">{c.key}</a> <span className="font-normal text-muted">{c.stability.reason}, after {plural(c.stability.attempts ?? 1, 'attempt')}</span></h3>
                {!!c.stability.advice?.length && <AdviceList advice={c.stability.advice} />}
                <div className="grid gap-3 sm:grid-cols-3">
                  {FRAMES.map(([kind, label]) => item.files.filter((f) => f.kind === kind && f.capture_id === c.id).map((f) => <Picture key={f.id} sha={f.sha256} caption={label} />))}
                </div>
                {!!c.stability.pairs?.length && <p className="text-sm text-muted">Difference between frames, in order: {c.stability.pairs.map((p) => (p.dimensionsMatch ? `${p.mismatchPct.toFixed(3)}%` : 'another size')).join(', ')}</p>}
              </div>
            ))}
          </Section>
        )}

        {!!d.pageErrors?.length && <Section title="JavaScript exceptions"><ul className="space-y-2">{d.pageErrors.map((e, i) => <li key={i}><pre className="mono max-h-48 overflow-auto whitespace-pre-wrap break-words text-sm text-bad">{e}</pre></li>)}</ul></Section>}

        <Section title="Messages and requests">
          <Check checked={problemsOnly} onChange={(e) => setProblemsOnly(e.target.checked)} label="Only problems" className="text-sm" />
          {messages.length === 0 && requests.length === 0 && <p className="text-sm text-muted">{problemsOnly ? 'No warnings, errors or failed requests.' : 'None recorded.'}</p>}
          {messages.length > 0 && (
            <ul className="max-h-72 space-y-1 overflow-auto text-sm" tabIndex={0} aria-label="Console messages">
              {messages.map((c, i) => <li key={i} className="grid gap-x-3 sm:grid-cols-[4rem_5rem_minmax(0,1fr)]"><span className="tabular text-muted">{(c.at / 1000).toFixed(1)} s</span><span className={cx(c.type === 'error' ? 'text-bad' : 'text-muted')}>{c.type}</span><span className="break-words">{c.text}{c.source && <span className="block break-all text-muted">{c.source}</span>}</span></li>)}
            </ul>
          )}
          {requests.length > 0 && (
            <div className="max-h-96 overflow-auto" tabIndex={0} role="group" aria-label="Requests">
              <Table head={['Request', 'Answer', 'Started', 'Took']}>
                {requests.map((n, i) => (
                  <Row key={i}><Cell className="break-all text-sm">{n.method} {n.url} <span className="text-muted">{n.type}</span></Cell>
                    <Cell label="Answer" className={cx('text-sm', bad(n) && 'text-bad')}>{n.error ?? n.status ?? 'none'}</Cell>
                    <Cell label="Started" className="tabular text-sm">{(n.at / 1000).toFixed(1)} s</Cell><Cell label="Took" className="tabular text-sm">{n.ms === null ? 'never finished' : `${n.ms} ms`}</Cell></Row>
                ))}
              </Table>
            </div>
          )}
        </Section>

        {!!d.events?.length && <Section title="Timeline"><Timeline events={d.events} /></Section>}

        <Section title="Attempts and states">
          <ol className="space-y-1 text-sm">{item.history.map((h) => <li key={h.seq} className="grid gap-x-3 sm:grid-cols-[5rem_5rem_minmax(0,1fr)]"><span className="tabular text-muted">{new Date(h.at).toLocaleTimeString()}</span><span className="text-muted">{h.attempt ? `attempt ${h.attempt}` : ''}</span><span className={cx('break-words', h.kind === 'retry' && 'text-warn')}>{h.text}</span></li>)}</ol>
          {phases.length > 0 && <p className="text-sm text-muted">Time spent: {phases.map(([p, ms]) => `${PHASES[p] ?? p} ${(ms / 1000).toFixed(1)} s`).join(' · ')}</p>}
          {start.length > 0 && <p className="text-sm text-muted">Of preparing: {start.map(([p, ms]) => `${START[p] ?? p} ${(ms / 1000).toFixed(1)} s`).join(' · ')}</p>}
        </Section>

        <Section title="Environment">
          <dl className="grid max-w-xl grid-cols-[10rem_minmax(0,1fr)] gap-y-1 text-sm">
            {Object.entries(d.environment ?? { browser: d.browserVersion ?? 'not known' }).map(([k, v]) => <div key={k} className="contents"><dt className="text-muted">{ENVIRONMENT[k] ?? k}</dt><dd className="break-words">{v ?? 'none'}</dd></div>)}
          </dl>
        </Section>

        {doms.length > 0 && (
          <Section title="HTML of the page" hint="As text, without scripts, field contents and masked elements.">
            <ul>{doms.map((f) => <li key={f.id}><a href={`/api/run-artifacts/${f.id}`} download className="inline-block py-1 text-link hover:underline">{f.name}</a></li>)}</ul>
          </Section>
        )}
        {expires && <p className="text-sm text-muted">Pictures and HTML are deleted after {new Date(expires).toLocaleDateString()}; the text stays with the run.</p>}
      </div>
    </div>
  );
}
