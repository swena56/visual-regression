import type { TraceEvent } from '../../shared/explanation';
import { cx } from '../ui';

const KIND: Record<TraceEvent['kind'], [label: string, tone?: string]> = {
  step: ['step'], navigate: ['opened'], checkpoint: ['checkpoint'], log: ['log'],
  console: ['console', 'text-bad'], error: ['error', 'text-bad'], request: ['request', 'text-warn'],
};

/** What happened while a scenario ran, in order. Times count from the start of its script. */
export function Timeline({ events, className }: { events: TraceEvent[]; className?: string }) {
  return (
    <ol className={cx('max-h-72 overflow-auto text-sm', className)} tabIndex={0} aria-label="Timeline">
      {events.map((e, i) => (
        <li key={i} className="grid grid-cols-[3.5rem_5.5rem_minmax(0,1fr)] gap-x-2 py-0.5">
          <span className="tabular text-right text-muted">{(e.at / 1000).toFixed(1)} s</span>
          <span className={KIND[e.kind]?.[1] ?? 'text-muted'}>{KIND[e.kind]?.[0] ?? e.kind}</span>
          <span className="break-words">{e.text}</span>
        </li>
      ))}
    </ol>
  );
}
