import { useEffect, useState } from 'react';
import type { Insights } from '../../shared/insights';
import { api } from '../lib/api';
import { plural } from '../lib/format';
import type { Navigate } from '../lib/prefs';
import { Cell, EmptyState, Loading, Notice, Row, Select, Table } from '../ui';

const PERIODS = [14, 30, 90, 365];

/** "45 s", "12 min", "3.5 h", "2.1 days"; a dash when nothing was measured. */
function duration(seconds: number | null): string {
  if (seconds === null) return '–';
  if (seconds < 90) return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)} min`;
  return seconds < 172_800 ? `${(seconds / 3600).toFixed(1)} h` : `${(seconds / 86_400).toFixed(1)} days`;
}
const share = (n: number, of: number) => (of ? `${((n / of) * 100).toFixed(n && n / of < 0.1 ? 1 : 0)}%` : '–');

/** How the checks of a project have done: what is flaky, what keeps changing, and how long decisions take. */
export function ProjectInsights({ projectId, navigate }: { projectId: string; navigate: Navigate }) {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<Insights | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    setError(null);
    api<Insights>(`/api/projects/${projectId}/insights?days=${days}`).then((d) => { if (current) setData(d); }).catch((e: Error) => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [projectId, days]);

  if (error) return <Notice tone="bad">The insights could not be loaded: {error}</Notice>;
  if (!data) return <Loading what="the insights" />;
  const { review, coverage } = data;
  const facts: [string, string, string][] = [
    ['Time to a decision', duration(review.median), review.decided ? `median of ${plural(review.decided, 'decision')}; 9 of 10 within ${duration(review.p90)}` : 'no decision recorded in this period'],
    ['Waiting for review', review.waiting.toLocaleString(), review.oldestWaiting ? `the oldest since ${new Date(review.oldestWaiting).toLocaleDateString()}` : 'nothing is waiting'],
    ['Checkpoints with a reference', share(coverage.withReference, coverage.checkpoints), `${coverage.withReference} of ${coverage.checkpoints} captured on the default branch`],
    ['Scenarios that ran', `${coverage.scenariosRun} of ${coverage.scenarios}`, coverage.ignoredAreas ? `${plural(coverage.ignoredAreas, 'ignored area')} not checked` : 'no ignored areas'],
  ];
  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted">Counted from the stored runs. Runs removed by automatic clean-up are not included.</p>
        <Select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>{PERIODS.map((d) => <option key={d} value={d}>Last {d} days</option>)}</Select>
      </div>
      {data.setAside.length > 0 && (
        <section>
          <h2 className="text-lg font-semibold">Set aside</h2>
          <p className="text-sm text-muted">Captured, but not counted until the day has passed. Take one back in from a capture of it, under More actions.</p>
          <Table head={['Checkpoint', 'Until', 'Reason', 'By']}>
            {data.setAside.map((a) => (
              <Row key={`${a.scenarioId}|${a.key}`}>
                <Cell className="font-medium">{a.scenario} / {a.key}</Cell><Cell label="Until" className="tabular whitespace-nowrap">{a.until}</Cell><Cell label="Reason">{a.reason}</Cell><Cell label="By" className="text-muted">{a.by}</Cell>
              </Row>
            ))}
          </Table>
        </section>
      )}
      {data.weeks.length === 0 ? <EmptyState title="No runs in this period">Choose a longer period, or run the project.</EmptyState> : (
        <>
          <dl className="grid gap-x-6 gap-y-4 sm:grid-cols-2 lg:grid-cols-4">
            {facts.map(([label, value, note]) => (
              <div key={label}><dt className="text-sm text-muted">{label}</dt><dd><span className="tabular block text-xl font-semibold">{value}</span><span className="block text-sm text-muted">{note}</span></dd></div>
            ))}
          </dl>
          <section>
            <h2 className="text-lg font-semibold">Unreliable checkpoints</h2>
            <p className="text-sm text-muted">Did not settle, or changed once and passed again right after against the same reference.</p>
            {data.flaky.length === 0 ? <p className="mt-2">None in this period.</p> : (
              <Table head={['Checkpoint', 'Unstable', 'Came and went', 'Needed a retry', 'Keeps changing']}>
                {data.flaky.map((f) => (
                  <Row key={`${f.scenarioId}|${f.key}|${f.viewport}|${f.browser}`}>
                    <Cell><button onClick={() => navigate(`/projects?id=${projectId}&scenario=${f.scenarioId}`)} className="ctl text-left font-medium hover:underline">{f.scenario} / {f.key}</button> <span className="text-muted">{f.viewport}</span></Cell>
                    <Cell label="Unstable" className="tabular">{f.unstable} of {f.captures}</Cell>
                    <Cell label="Came and went" className="tabular">{f.cameAndWent}</Cell>
                    <Cell label="Needed a retry" className="tabular">{f.retried}</Cell>
                    <Cell label="Keeps changing">{f.element ? <span title={f.selector ?? undefined}>{f.element}</span> : f.differed.length ? f.differed.join(', ') : <span className="text-muted">not known</span>}</Cell>
                  </Row>
                ))}
              </Table>
            )}
          </section>
          <section>
            <h2 className="text-lg font-semibold">Why scenarios failed</h2>
            <p className="text-sm text-muted">Failures of one run that share a failed request or page error count as one cause.</p>
            {data.failures.length === 0 ? <p className="mt-2">No scenario failed in this period.</p> : (
              <Table head={['Cause', 'Failures', 'Runs', 'Scenarios', 'Last seen']}>
                {data.failures.map((f) => (
                  <Row key={f.key}>
                    <Cell className="mono break-words lg:w-1/2">{f.text}</Cell>
                    <Cell label="Failures" className="tabular">{f.count}</Cell>
                    <Cell label="Runs" className="tabular">{f.runs}</Cell>
                    <Cell label="Scenarios">{f.scenarios.slice(0, 3).join(', ')}{f.scenarios.length > 3 && ` and ${f.scenarios.length - 3} more`}</Cell>
                    <Cell label="Last seen"><a href={`#/runs?id=${f.lastRunId}`} className="inline-block py-1 text-link hover:underline">{new Date(f.lastAt).toLocaleString()}</a></Cell>
                  </Row>
                ))}
              </Table>
            )}
          </section>
          <section>
            <h2 className="text-lg font-semibold">Components that change most</h2>
            {data.components.length === 0 ? <p className="mt-2 text-muted">No change in this period could be traced to a component.</p> : (
              <Table head={['Component', 'Changes', 'Checkpoints', 'High severity', 'Promoted', 'Rejected', 'Pending']}>
                {data.components.map((c) => (
                  <Row key={c.component}>
                    <Cell className="break-all font-medium">{c.component === 'page' ? 'directly on the page' : c.component}</Cell>
                    {([['Changes', c.changes], ['Checkpoints', c.checkpoints], ['High severity', c.high], ['Promoted', c.promoted], ['Rejected', c.rejected], ['Pending', c.pending]] as const)
                      .map(([label, n]) => <Cell key={label} label={label} className="tabular">{n}</Cell>)}
                  </Row>
                ))}
              </Table>
            )}
          </section>
          <section>
            <h2 className="text-lg font-semibold">Week by week</h2>
            <Table head={['Week of', 'Runs', 'Captures', 'Changed', 'Unstable', 'Scenario time (median, 95%)', 'Time to a decision']}>
              {data.weeks.map((w) => (
                <Row key={w.week}>
                  <Cell className="font-medium">{new Date(`${w.week}T00:00:00Z`).toLocaleDateString([], { timeZone: 'UTC', dateStyle: 'medium' })}</Cell>
                  <Cell label="Runs" className="tabular">{w.runs}</Cell>
                  <Cell label="Captures" className="tabular">{w.captures}</Cell>
                  <Cell label="Changed" className="tabular">{share(w.changed, w.captures)}</Cell>
                  <Cell label="Unstable" className="tabular">{share(w.unstable, w.captures)}</Cell>
                  <Cell label="Scenario time" className="tabular">{duration(w.p50)}, {duration(w.p95)}</Cell>
                  <Cell label="Time to a decision" className="tabular">{duration(w.toDecision)}</Cell>
                </Row>
              ))}
            </Table>
          </section>
        </>
      )}
    </div>
  );
}
