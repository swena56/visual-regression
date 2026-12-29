import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { itemName, plural } from '../lib/format';
import { Button, Cell, EmptyState, Loading, Notice, PageHeader, Row, StatusBadge, Table } from '../ui';

interface Worker { id: string; host: string; slots: number; sandbox: string; problem: string | null; started_at: string; heartbeat_at: string; alive: boolean; busy: number }
interface Running { id: string; run_id: string; state: string; current_step: string | null; attempts: number; viewport: string; seconds: number; worker_id: string | null; scenario_name: string; row_key: string; project_name: string }
interface Monitor { workers: Worker[]; queue: { waiting: number; delayed: number; oldestSeconds: number | null }; running: Running[] }

export const duration = (s: number) => (s < 90 ? `${Math.round(s)} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

/** What the server is doing right now, over all projects: its workers, the queue and what is running. */
export function MonitorPage({ navigate }: { navigate: (to: string) => void }) {
  const [m, setM] = useState<Monitor | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = () => api<Monitor>('/api/monitor').then((r) => { if (alive) { setM(r); setError(null); } }).catch((e: Error) => alive && setError(e.message));
    void tick();
    const t = setInterval(tick, 2000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  if (!m) return error ? <Notice tone="bad" className="m-4">{error}</Notice> : <Loading />;
  const up = m.workers.filter((w) => w.alive);
  const slots = up.reduce((n, w) => n + w.slots, 0);
  const busy = up.reduce((n, w) => n + w.busy, 0);
  return (
    <div className="h-full overflow-auto p-4 md:p-6">
      <div className="mx-auto max-w-5xl space-y-8">
        <PageHeader title="Monitor" meta={`${busy} of ${plural(slots, 'slot')} in use · ${m.queue.waiting} waiting${m.queue.oldestSeconds ? `, the oldest for ${duration(m.queue.oldestSeconds)}` : ''}${m.queue.delayed ? ` · ${m.queue.delayed} waiting to be tried again` : ''}`} />
        {error && <Notice tone="bad">Not up to date: {error}</Notice>}
        {up.length === 0 && m.workers.filter((w) => w.problem).map((w) => <Notice key={w.id} tone="bad">The worker on {w.host} does not start: {w.problem}. What to do is in docs/RUNBOOK.md, under “The worker refuses to start”.</Notice>)}
        {up.length === 0 && !m.workers.some((w) => w.problem) && <Notice tone="bad">No worker is running, so nothing in the queue will start. Check that the server or its worker process is up, and that WORKER_ENABLED is not false everywhere.</Notice>}
        <section aria-label="Running now" className="space-y-2">
          <h2 className="text-lg font-semibold">Running now</h2>
          {m.running.length === 0 ? <EmptyState title="Nothing is running">{m.queue.waiting ? 'Waiting scenarios start as soon as a worker is free, or their project is below its limit.' : 'Start a run from a project.'}</EmptyState> : (
            <Table head={['Scenario', 'State', 'Step', 'Time', <span key="a" className="sr-only">Actions</span>]}>
              {m.running.map((i) => (
                <Row key={i.id}>
                  <Cell className="font-medium">{itemName(i)} <span className="font-normal text-muted">{i.project_name} · {i.viewport}</span></Cell>
                  <Cell label="State"><StatusBadge status={i.state} />{i.attempts > 1 && <span className="block text-sm text-muted">attempt {i.attempts}</span>}</Cell>
                  <Cell label="Step" className="break-words text-muted">{i.current_step ?? '–'}</Cell>
                  <Cell label="Time" className="tabular">{duration(i.seconds)}</Cell>
                  <Cell className="md:w-px"><Button size="sm" onClick={() => navigate(`/runs?id=${i.run_id}`)}>Open run</Button></Cell>
                </Row>
              ))}
            </Table>
          )}
        </section>
        <section aria-label="Workers" className="space-y-2">
          <h2 className="text-lg font-semibold">Workers</h2>
          <Table head={['Worker', 'Status', 'In use', 'Scripts run', 'Running since']}>
            {m.workers.filter((w) => !w.problem).map((w) => (
              <Row key={w.id}>
                <Cell className="mono break-all">{w.id}</Cell>
                <Cell label="Status">{w.alive ? <span className="text-ok">working</span> : <span className="text-bad">no answer since {new Date(w.heartbeat_at).toLocaleString()}</span>}</Cell>
                <Cell label="In use">{w.busy} of {w.slots}</Cell>
                <Cell label="Scripts run">{w.sandbox === 'bubblewrap' ? 'in a sandbox' : <span className="text-warn">without a sandbox: they can read this server’s files</span>}</Cell>
                <Cell label="Running since" className="text-muted">{new Date(w.started_at).toLocaleString()}</Cell>
              </Row>
            ))}
          </Table>
        </section>
      </div>
    </div>
  );
}
