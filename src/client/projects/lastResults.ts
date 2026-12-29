import { useEffect, useState } from 'react';
import { isFailed, isTerminal } from '../../shared/execution';
import { api } from '../lib/api';

interface Item { id: string; status: string; superseded: boolean; scenario_id: string }
interface Capture { scenario_id: string; status: string; review_status: string; superseded: boolean; aside: unknown }

/** The most serious first: one bad screen size must not hide behind a good one. */
const ORDER = ['script_failure', 'infra_failure', 'timed_out', 'cancelled', 'running', 'queued', 'rejected', 'unstable', 'visual_change', 'missing_reference', 'approved', 'promoted', 'passed'];
const rank = (s: string) => { const i = ORDER.indexOf(s); return i < 0 ? ORDER.length : i; };

/** How each scenario did in the last run of the project; null without one. Left out when it cannot be read, as the list is of use without it. */
export function useLastResults(projectId: string): { runId: string; of: Map<string, string> } | null {
  const [results, setResults] = useState<{ runId: string; of: Map<string, string> } | null>(null);
  useEffect(() => {
    let alive = true;
    setResults(null);
    const read = async () => {
      const [last] = await api<{ id: string }[]>(`/api/runs?projectId=${projectId}&limit=1`);
      if (!last) return;
      const [run, captures] = await Promise.all([
        api<{ items: Item[] }>(`/api/runs/${last.id}`), api<{ items: Capture[] }>(`/api/captures?runId=${last.id}&limit=500`),
      ]);
      const of = new Map<string, string>();
      const add = (id: string, status: string) => { if (!of.has(id) || rank(status) < rank(of.get(id)!)) of.set(id, status); };
      for (const i of run.items) if (!i.superseded && (isFailed(i.status) || !isTerminal(i.status) || i.status === 'cancelled')) add(i.scenario_id, i.status);
      for (const c of captures.items) if (!c.superseded && !c.aside) add(c.scenario_id, c.review_status === 'pending' ? c.status : c.review_status);
      if (alive) setResults({ runId: last.id, of });
    };
    read().catch(() => undefined);
    return () => { alive = false; };
  }, [projectId]);
  return results;
}
