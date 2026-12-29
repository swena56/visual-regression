import { useEffect, useRef, useState } from 'react';
import type { RunEvent, RunEventKind } from '../../shared/execution';
import { Check, cx } from '../ui';

const TONE: Partial<Record<RunEventKind, string>> = { state: 'text-info', retry: 'text-warn', error: 'text-bad', console: 'text-bad', request: 'text-warn' };

/** The log of a run as it is written. Follows the newest line until someone scrolls up. */
export function RunLog({ lines, names, connection }: { lines: RunEvent[]; names: Map<string, string>; connection: 'live' | 'polling' | 'connecting' | null }) {
  const [follow, setFollow] = useState(true);
  const box = useRef<HTMLOListElement>(null);
  useEffect(() => { if (follow && box.current) box.current.scrollTop = box.current.scrollHeight; }, [lines, follow]);
  return (
    <section aria-label="Log" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold">Log{connection && <span className="ml-2 text-sm font-normal text-muted">{connection === 'live' ? 'live' : connection === 'polling' ? 'updated every few seconds' : 'connecting…'}</span>}</h2>
        <Check checked={follow} onChange={(e) => setFollow(e.target.checked)} label="Follow" className="text-sm" />
      </div>
      <ol ref={box} tabIndex={0} aria-label="Log lines" className="max-h-80 overflow-auto rounded-md border border-line bg-canvas p-2 text-sm"
        onWheel={(e) => { if (e.deltaY < 0) setFollow(false); }}>
        {lines.length === 0 && <li className="text-muted">Nothing yet</li>}
        {lines.map((l) => (
          <li key={l.seq} className="grid gap-x-3 py-0.5 sm:grid-cols-[5rem_10rem_5rem_minmax(0,1fr)]">
            <span className="tabular text-muted">{new Date(l.at).toLocaleTimeString()}</span>
            <span className="truncate text-muted" title={l.worker ? `worker ${l.worker}, attempt ${l.attempt}` : undefined}>{l.item_id ? names.get(l.item_id) ?? '' : 'run'}</span>
            <span className={cx(TONE[l.kind] ?? 'text-muted')}>{l.kind}</span>
            <span className="break-words">{l.text}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
