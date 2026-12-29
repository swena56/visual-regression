import type { ReactNode } from 'react';
import { thumbUrl } from '../lib/api';
import { plural } from '../lib/format';
import { Button, cx, IconButton, StatusBadge } from '../ui';
import { ineligibleReason, PAGE, statusOf, type CaptureRow } from './model';

/** A picture is cut off below this height, as a multiple of its width. */
const TALLEST = 1.25;

/** What still needs a decision first, then in the order of the scenarios. */
export const gridOrder = (rows: CaptureRow[]) => [...rows].sort((a, b) => Number(!!ineligibleReason(a)) - Number(!!ineligibleReason(b))
  || a.project_name.localeCompare(b.project_name) || a.scenario_name.localeCompare(b.scenario_name) || a.key.localeCompare(b.key, undefined, { numeric: true }) || a.viewport.localeCompare(b.viewport));

/** Many pictures at once, large enough to see what is wrong with one: untick it, and decide about the rest together. */
export function CaptureGrid({ title, rows, loaded, total, offset, onOffset, selected, onToggle, onSelect, onOpen, onList, messages, decision }: {
  title: string; rows: CaptureRow[]; loaded: boolean; total: number; offset: number; onOffset: (o: number) => void;
  selected: Set<string>; onToggle: (id: string) => void; onSelect: (ids: string[]) => void; onOpen: (id: string) => void; onList: () => void;
  messages: ReactNode; decision: ReactNode;
}) {
  const eligible = rows.filter((r) => !ineligibleReason(r));
  const ticked = eligible.filter((r) => selected.has(r.id)).length;
  return (
    <section aria-label="Captures" className="flex min-w-0 flex-1 flex-col bg-canvas">
      {messages}
      <header className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2.5">
        <h2 className="font-semibold">{title}</h2>
        <span role="status" className="text-sm text-muted">{eligible.length ? `${ticked} of ${plural(eligible.length, 'picture')} ticked` : loaded ? 'Nothing left to promote here' : 'Loading…'}</span>
        <span className="ml-auto flex flex-wrap items-center gap-1.5">
          {total > PAGE && (
            <span className="flex items-center text-sm text-muted">Page {Math.floor(offset / PAGE) + 1} of {Math.ceil(total / PAGE)}
              <IconButton size="sm" icon="chevronLeft" label="Previous page" disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - PAGE))} />
              <IconButton size="sm" icon="chevronRight" label="Next page" disabled={offset + PAGE >= total} onClick={() => onOffset(offset + PAGE)} />
            </span>
          )}
          <Button size="sm" disabled={ticked === eligible.length} onClick={() => onSelect(eligible.map((r) => r.id))}>Tick all</Button>
          <Button size="sm" disabled={!selected.size} onClick={() => onSelect([])}>Untick all</Button>
          <Button size="sm" onClick={onList}>Show as a list</Button>
        </span>
      </header>
      <div className="min-h-0 flex-1 overflow-auto px-4 pb-4" tabIndex={0} role="group" aria-label="Pictures">
        <ul className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,18rem),1fr))] items-start gap-4">
          {rows.map((r) => {
            const why = ineligibleReason(r);
            const ratio = r.width && r.height ? r.height / r.width : 0.75;
            const cut = ratio > TALLEST * 1.05;
            const on = selected.has(r.id);
            return (
              // Pictures out of sight are neither loaded nor laid out.
              <li key={r.id} className={cx('overflow-hidden rounded-lg border bg-raised [contain-intrinsic-size:auto_20rem] [content-visibility:auto]', on ? 'border-accent' : 'border-line')}>
                <label className={cx('block', why ? 'opacity-60' : 'cursor-pointer')}>
                  <span className="checker block overflow-hidden border-b border-line" style={{ aspectRatio: `1 / ${Math.min(ratio, TALLEST)}` }}>
                    {r.current_sha256 && <img src={thumbUrl(r.current_sha256, 512)!} loading="lazy" decoding="async" alt="" className="block w-full" />}
                  </span>
                  <span className="flex min-w-0 items-center gap-2.5 px-3 pt-2">
                    <input type="checkbox" checked={on} disabled={!!why} onChange={() => onToggle(r.id)} className="size-4 shrink-0" aria-label={`${r.key}, ${r.viewport}, ${r.scenario_name}`} />
                    <span className="min-w-0 flex-1 truncate font-medium" title={r.key}>{r.key}</span>
                  </span>
                </label>
                <div className="flex items-center gap-2 px-3 pb-2 text-sm text-muted">
                  <span className="min-w-0 flex-1 truncate pl-6.5" title={`${r.scenario_name} · ${r.viewport}`}>{r.viewport} · {r.scenario_name}</span>
                  {why ? <StatusBadge status={statusOf(r)} /> : cut && <span className="shrink-0">top only</span>}
                  <Button size="sm" variant="link" onClick={() => onOpen(r.id)}>Open<span className="sr-only"> {r.key}, {r.viewport}</span></Button>
                </div>
              </li>
            );
          })}
        </ul>
        {loaded && rows.length === 0 && <p className="py-6 text-muted">Nothing here. <Button variant="link" onClick={onList}>Show the list</Button></p>}
      </div>
      {decision}
    </section>
  );
}
