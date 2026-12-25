import { useEffect, useRef, useState } from 'react';
import type { RunEvent } from '../../shared/execution';
import { api } from './api';

export interface LiveItem { id: string; status: string; phase: string | null; step: string | null; attempts: number }
export interface LiveRun { status: string; items: LiveItem[] | null }

/** Lines kept on screen. All of them stay on the server. */
const KEEP = 1000;
const POLL_MS = 3000;

/**
 * Follows a run: its log and where each scenario stands. After an interruption the browser reconnects and asks for the
 * lines it missed. Where streams do not get through, such as behind some proxies, it asks every few seconds instead.
 */
export function useLiveRun(runId: string, active: boolean): { lines: RunEvent[]; run: LiveRun | null; connection: 'live' | 'polling' | 'connecting' } {
  const [lines, setLines] = useState<RunEvent[]>([]);
  const [run, setRun] = useState<LiveRun | null>(null);
  const [connection, setConnection] = useState<'live' | 'polling' | 'connecting'>('connecting');
  const last = useRef(0);
  useEffect(() => { last.current = 0; setLines([]); setRun(null); }, [runId]);

  useEffect(() => {
    let ended = false;
    let timer: number | undefined;
    const add = (more: RunEvent[]) => {
      // A line can come twice, when a reconnect overlaps with one that was on its way.
      const fresh = more.filter((l) => l.seq > last.current);
      if (!fresh.length) return;
      last.current = fresh[fresh.length - 1].seq;
      setLines((l) => [...l, ...fresh].slice(-KEEP));
    };
    const catchUp = () => api<RunEvent[]>(`/api/runs/${runId}/events?after=${last.current}&limit=2000`).then((l) => { if (!ended) add(l); });
    if (!active) {
      void catchUp().catch(() => undefined);
      return () => { ended = true; };
    }
    const poll = async () => {
      await catchUp().catch(() => undefined);
      if (!ended) timer = window.setTimeout(() => void poll(), POLL_MS);
    };
    let failures = 0;
    const source = new EventSource(`/api/runs/${runId}/stream?after=${last.current}`);
    source.onopen = () => { failures = 0; setConnection('live'); };
    source.addEventListener('line', (e) => add([JSON.parse((e as MessageEvent<string>).data) as RunEvent]));
    source.addEventListener('run', (e) => setRun(JSON.parse((e as MessageEvent<string>).data) as LiveRun | null));
    source.addEventListener('end', () => source.close());
    source.onerror = () => {
      // The browser tries again by itself, unless the answer was not a stream at all.
      if (source.readyState !== EventSource.CLOSED && ++failures < 5) { setConnection('connecting'); return; }
      source.close();
      if (!ended && timer === undefined) { setConnection('polling'); void poll(); }
    };
    return () => { ended = true; source.close(); clearTimeout(timer); };
  }, [runId, active]);
  return { lines, run, connection };
}
