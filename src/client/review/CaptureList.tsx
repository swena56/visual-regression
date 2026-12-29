import type { MouseEvent, Ref, RefObject } from 'react';
import { Icon } from '../components/Icon';
import { thumbUrl } from '../lib/api';
import { Button, cx, Field, IconButton, Input, Popover, Select, StatusBadge } from '../ui';
import { SeverityTag } from './WhatChanged';
import { ineligibleReason, PAGE, QUICK, statusOf, type CaptureRow, type Entry, type Group, type SortKey } from './model';

const MAIN_FILTERS = ['all', 'changed', 'missing', 'pending'];

export interface Filters { quick: string; viewport: string; minPct: string; sort: SortKey; search: string }

/** Search, filters and the grouped captures. Only the rows in view are rendered. */
export function CaptureList({ filters, onFilter, viewports, searchRef, listRef, onScroll, windowed, height, rowsLoaded, visible, total, decided, toDecide, runId, onAllRuns, offset, onOffset, selected, activeId, collapsed, multiBrowser, onToggleCollapsed, onToggleGroup, onCheckbox, onOpen, onSelectAll, onGrid }: {
  filters: Filters; onFilter: (change: Partial<Filters>) => void; viewports: string[];
  searchRef: Ref<HTMLInputElement>; listRef: RefObject<HTMLDivElement | null>; onScroll: (top: number) => void;
  windowed: Entry[]; height: number; rowsLoaded: number | null; visible: CaptureRow[]; total: number; decided: number; toDecide: number;
  runId: string | null; onAllRuns: () => void; offset: number; onOffset: (o: number) => void;
  selected: Set<string>; activeId: string | null; collapsed: Set<string>; multiBrowser: boolean;
  onToggleCollapsed: (key: string) => void; onToggleGroup: (g: Group) => void;
  onCheckbox: (r: CaptureRow, e: MouseEvent) => void; onOpen: (r: CaptureRow, e: MouseEvent) => void; onSelectAll: () => void; onGrid: () => void;
}) {
  const { quick, viewport, minPct, sort, search } = filters;
  // Filters set in the menu are named here, so that a short list never has a hidden cause.
  const hidden = [!MAIN_FILTERS.includes(quick) && QUICK.find((q) => q.id === quick)?.label, viewport, minPct && `at least ${minPct}% changed`].filter(Boolean);
  const clear = () => onFilter({ quick: 'all', viewport: '', minPct: '', search: '' });
  return (
    <>
      <div className="space-y-2 px-3 pb-2 pt-2.5">
        <div className="flex gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Icon name="search" size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
            <Input ref={searchRef} value={search} onChange={(e) => onFilter({ search: e.target.value })} placeholder="Search captures" aria-label="Search captures" title="Search (/)" className="w-full pl-8" />
          </div>
          <Popover iconOnly="filter" variant="secondary" label="Filter and sort" className={cx(hidden.length > 0 && 'border-accent text-link')} panel={() => (
            <div className="w-60 space-y-3 p-3">
              <Field label="Show"><Select value={quick} onChange={(e) => onFilter({ quick: e.target.value })}>{QUICK.map((q) => <option key={q.id} value={q.id}>{q.label}</option>)}</Select></Field>
              <Field label="Viewport"><Select value={viewport} onChange={(e) => onFilter({ viewport: e.target.value })}><option value="">All</option>{viewports.map((v) => <option key={v}>{v}</option>)}</Select></Field>
              <Field label="Changed at least (%)"><Input type="number" min="0" step="0.01" value={minPct} onChange={(e) => onFilter({ minPct: e.target.value })} placeholder="any" /></Field>
              <Field label="Order"><Select value={sort} onChange={(e) => onFilter({ sort: e.target.value as SortKey })}><option value="project">By scenario</option><option value="severity">Most severe first</option><option value="component">By component</option><option value="diff">Largest change first</option><option value="newest">Newest first</option></Select></Field>
            </div>
          )} />
        </div>
        <div role="group" aria-label="Show" className="flex flex-wrap gap-0.5 lg:gap-1">
          {QUICK.filter((q) => MAIN_FILTERS.includes(q.id)).map((q) => (
            <button key={q.id} aria-pressed={quick === q.id} onClick={() => onFilter({ quick: q.id })}
              className={cx('ctl h-7 rounded-md px-2 text-sm lg:px-2.5', quick === q.id ? 'bg-hover font-medium' : 'text-muted hover:bg-hover hover:text-fg')}>{q.label}</button>
          ))}
        </div>
        {hidden.length > 0 && <p className="text-sm">Only {hidden.join(', ')} <Button size="sm" variant="link" onClick={clear}>Clear filters</Button></p>}
        <div className="flex items-center justify-between text-sm text-muted">
          <span>{toDecide ? `${decided} of ${toDecide} decided` : 'Nothing to decide'} · {total > visible.length ? `${visible.length} of ${total}` : total} shown</span>
          {runId && <button onClick={onAllRuns} className="ctl text-link hover:underline">Show all runs</button>}
        </div>
        {toDecide > 0 && <div aria-hidden className="h-1 overflow-hidden rounded-full bg-hover"><div className="h-full rounded-full bg-ok-dot transition-[width]" style={{ width: `${(decided / toDecide) * 100}%` }} /></div>}
        {total > PAGE && (
          <div className="flex items-center justify-between text-sm text-muted">
            <span>Page {Math.floor(offset / PAGE) + 1} of {Math.ceil(total / PAGE)}</span>
            <span className="flex">
              <IconButton size="sm" icon="chevronLeft" label="Previous page" disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - PAGE))} />
              <IconButton size="sm" icon="chevronRight" label="Next page" disabled={offset + PAGE >= total} onClick={() => onOffset(offset + PAGE)} />
            </span>
          </div>
        )}
      </div>

      <div ref={listRef} onScroll={(e) => onScroll(e.currentTarget.scrollTop)} className="relative min-h-0 flex-1 overflow-auto">
        {rowsLoaded === null && <p role="status" className="p-4 text-sm text-muted">Loading captures…</p>}
        {rowsLoaded !== null && visible.length === 0 && (
          <div className="p-4 text-sm text-muted">
            <p>{rowsLoaded ? 'No capture matches this search.' : quick === 'all' && !hidden.length ? 'No captures yet. They appear here when a run has finished.' : 'No capture matches these filters.'}</p>
            {(quick !== 'all' || hidden.length > 0 || search) && <Button size="sm" className="mt-2" onClick={clear}>Show everything</Button>}
          </div>
        )}
        <div style={{ height }} className="relative">
          {windowed.map((e) => {
            if (e.kind === 'group') {
              const g = e.group;
              const eligible = g.items.filter((r) => !ineligibleReason(r));
              const isCollapsed = collapsed.has(g.key);
              return (
                <div key={e.key} style={{ top: e.top, height: e.h }} className="absolute inset-x-0 flex items-center gap-2.5 border-t border-line pl-3 pr-1 text-sm">
                  <input type="checkbox" checked={eligible.length > 0 && eligible.every((r) => selected.has(r.id))} disabled={!eligible.length} onChange={() => onToggleGroup(g)}
                    className="size-4 shrink-0" aria-label={`Select all of ${g.component ?? `${g.scenario}, ${g.checkpoint}`} that can be promoted`} />
                  {/* The checkpoint is what tells groups apart, so it comes first and the scenario takes a line of its own. */}
                  <div className="min-w-0 flex-1 leading-tight" title={g.component ? `${g.project} · changes in ${g.component}` : `${g.project} · ${g.scenario} · ${g.checkpoint}`}>
                    {g.component ? <><span className="block truncate text-base font-semibold">{g.component}</span><span className="block truncate text-xs text-muted">{g.items.length} changed here</span></>
                      : <><span className="block truncate text-base font-semibold">{g.checkpoint}</span><span className="block truncate text-xs text-muted">{g.scenario}</span></>}
                  </div>
                  <button onClick={() => onToggleCollapsed(g.key)} aria-label={g.component ?? `${g.scenario}, ${g.checkpoint}`} aria-expanded={!isCollapsed} className="grid h-full w-8 shrink-0 pointer-coarse:w-11 place-items-center text-muted">
                    <Icon name={isCollapsed ? 'chevronRight' : 'chevronDown'} size={14} />
                  </button>
                </div>
              );
            }
            const r = e.row;
            return (
              <div key={e.key} data-capture={r.id} style={{ top: e.top, height: e.h }} onClick={(ev) => onOpen(r, ev)}
                className={cx('absolute inset-x-0 flex cursor-pointer items-center gap-2.5 pr-3', r.id === activeId ? 'bg-selected shadow-[inset_3px_0_0_var(--color-accent)]' : 'hover:bg-hover')}>
                {/* The space around the box counts too: it is small for a finger. */}
                <span onClick={(ev) => onCheckbox(r, ev)} className="flex h-full items-center pl-3 pr-1">
                  <input type="checkbox" checked={selected.has(r.id)} onChange={() => undefined} className="size-4" aria-label={`Select ${r.viewport}${multiBrowser ? ` ${r.browser_key}` : ''}, ${r.key}, ${r.scenario_name}`} />
                </span>
                <div className="h-12 w-18 shrink-0 overflow-hidden rounded border border-line bg-hover">
                  {r.current_sha256
                    ? <img src={thumbUrl(r.current_sha256, 192) ?? undefined} width={72} height={48} loading="lazy" decoding="async" alt="" className="h-full w-full object-contain" />
                    : <div className="flex h-full items-center justify-center text-xs text-muted">no image</div>}
                </div>
                {/* The click is handled by the row. The button makes it reachable by keyboard and known to screen readers. */}
                <button type="button" aria-current={r.id === activeId || undefined} className="flex h-full min-w-0 flex-1 flex-col justify-center text-left focus-visible:-outline-offset-2">
                  <span className="block w-full truncate" title={r.browser_key}>{sort === 'component' && r.component && <><span aria-hidden>{r.key}</span><span aria-hidden className="text-muted"> · </span></>}{r.viewport}{multiBrowser && <span className="text-muted"> · {r.browser_key}</span>}<span className="sr-only">, {r.key}, {r.scenario_name}, </span></span>
                  <span className="flex items-center gap-2 text-sm text-muted">
                    <StatusBadge status={statusOf(r)} />
                    {!!r.mismatch_pct && <span className="tabular">{r.mismatch_pct.toFixed(2)}%</span>}
                    {r.severity && r.review_status === 'pending' && <SeverityTag severity={r.severity} />}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      </div>
      <div className="flex justify-between border-t border-line px-2 py-1">
        <Button size="sm" variant="link" onClick={onGrid} disabled={!visible.length} title="Large pictures next to each other">Show as a grid</Button>
        <Button size="sm" variant="link" onClick={onSelectAll} disabled={!visible.some((r) => !ineligibleReason(r))} title="Shift-click a checkbox to select a range">Select all eligible</Button>
      </div>
    </>
  );
}
