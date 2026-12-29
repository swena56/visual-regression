import type { ComponentProps, ReactNode } from 'react';
import { Icon } from '../components/Icon';
import { cx, IconButton } from './controls';

export type Tone = 'ok' | 'warn' | 'bad' | 'info' | 'neutral';
const DOT: Record<Tone, string> = { ok: 'bg-ok-dot', warn: 'bg-warn-dot', bad: 'bg-bad-dot', info: 'bg-info-dot', neutral: 'bg-line-strong' };
const SOFT: Record<Tone, string> = { ok: 'bg-ok-soft text-ok', warn: 'bg-warn-soft text-warn', bad: 'bg-bad-soft text-bad', info: 'bg-info-soft text-info', neutral: 'bg-surface text-fg' };

/** Every status of a run, a run item, a capture and a review: its colour, and its name when the raw one is not plain words. */
const STATUS: Record<string, [Tone, string?]> = {
  queued: ['neutral'], running: ['info'], done: ['ok'], cancelled: ['neutral'],
  failed: ['bad'], incomplete: ['warn'], needs_review: ['warn'], reviewed: ['neutral'],
  passed: ['ok'], visual_change: ['warn', 'changed'], missing_reference: ['info'], unstable: ['warn'],
  script_failure: ['bad'], infra_failure: ['bad'], timed_out: ['bad'],
  preparing: ['info'], executing: ['info'], stabilizing: ['info'], comparing: ['info'], finalizing: ['info'], completed: ['ok'],
  pending: ['neutral'], approved: ['ok'], promoted: ['ok'], rejected: ['bad'],
};
export const statusLabel = (status: string) => STATUS[status]?.[1] ?? status.replace(/_/g, ' ');

/** A pill with the status in words, so the colour is never the only sign. */
export function StatusBadge({ status, className }: { status: string; className?: string }) {
  const tone = STATUS[status]?.[0] ?? 'neutral';
  return (
    <span className={cx('inline-flex h-5 items-center gap-1.5 whitespace-nowrap rounded-full px-2 text-xs font-medium', tone === 'neutral' ? 'bg-hover text-fg' : SOFT[tone], className)}>
      <span className={cx('size-1.5 shrink-0 rounded-full', tone === 'neutral' ? 'bg-muted' : DOT[tone])} />{statusLabel(status)}
    </span>
  );
}

/** How many results there are of each kind: a bar in proportion, and the same in words. */
export function ResultBar({ counts }: { counts: [string, number][] }) {
  return (
    <div className="space-y-2.5">
      <div aria-hidden className="flex h-2 gap-0.5 overflow-hidden rounded-full">
        {counts.map(([k, n]) => <span key={k} className={cx('min-w-1.5', DOT[STATUS[k]?.[0] ?? 'neutral'])} style={{ flexGrow: n }} />)}
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
        {counts.map(([k, n]) => <span key={k} className="flex items-center gap-1.5"><b className="font-semibold tabular">{n}</b><StatusBadge status={k} /></span>)}
      </div>
    </div>
  );
}

/** A part of a page that belongs together, set off from the page behind it. */
export const Card = ({ className, ...rest }: ComponentProps<'div'>) => <div {...rest} className={cx('rounded-xl border border-line bg-canvas', className)} />;

/** A small label, such as a count or a kind. */
export const Tag = ({ tone = 'neutral', children, ...rest }: ComponentProps<'span'> & { tone?: Tone }) => (
  <span {...rest} className={cx('inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-xs font-medium', tone === 'neutral' ? 'bg-hover text-fg' : SOFT[tone])}>{children}</span>
);

/** A message that belongs to what is below it. Problems are announced to screen readers. */
export function Notice({ tone, action, onDismiss, className, children, ...rest }: Omit<ComponentProps<'div'>, 'children'> & { tone: Tone; action?: ReactNode; onDismiss?: () => void; children: ReactNode }) {
  return (
    <div role={tone === 'bad' ? 'alert' : undefined} {...rest} className={cx('flex items-center gap-2.5 rounded-md px-3 py-1.5 text-sm', SOFT[tone], className)}>
      {/* The icon belongs to the first line of the text, however tall the button next to it is. */}
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <Icon name={tone === 'ok' ? 'check' : tone === 'warn' || tone === 'bad' ? 'warning' : 'info'} size={16} className="mt-px shrink-0" />
        <div className="min-w-0 flex-1">{children}</div>
      </div>
      {action}
      {onDismiss && <IconButton icon="close" label="Dismiss" size="sm" onClick={onDismiss} className="-my-1 text-current" />}
    </div>
  );
}

/** The top of a page: what it is, a line about it, and its actions. */
export function PageHeader({ title, meta, actions, children }: { title: ReactNode; meta?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <header className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0"><h1 className="break-words text-xl font-semibold">{title}</h1>{meta && <div className="mt-0.5 text-sm text-muted">{meta}</div>}</div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </header>
  );
}

/** Shown where a list would be: why it is empty, and what to do next. */
export function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-1 px-6 py-12 text-center">
      <p className="font-medium">{title}</p>
      {children && <p className="max-w-md text-sm text-muted">{children}</p>}
      {action && <div className="mt-3 flex flex-wrap justify-center gap-2">{action}</div>}
    </div>
  );
}

export const Loading = ({ what }: { what?: string }) => <p role="status" className="px-4 py-12 text-center text-sm text-muted">Loading{what ? ` ${what}` : ''}…</p>;

/**
 * A table that becomes a list of stacked rows on a phone. There each cell shows its `label`; the first cell is the row's title.
 */
export function Table({ head, children, className }: { head: ReactNode[]; children: ReactNode; className?: string }) {
  return (
    <Card className="px-4 py-1"><table className={cx('block w-full text-left text-base md:table', className)}>
      <thead className="hidden text-sm text-muted md:table-header-group">
        <tr>{head.map((h, i) => <th key={i} scope="col" className="border-b border-line py-2 pr-4 font-normal last:pr-0">{h}</th>)}</tr>
      </thead>
      <tbody className="block md:table-row-group">{children}</tbody>
    </table></Card>
  );
}
export const Row = ({ className, ...rest }: ComponentProps<'tr'>) => (
  <tr {...rest} className={cx('block border-b border-line py-2.5 last:border-b-0 md:table-row md:py-0', className)} />
);
export function Cell({ label, className, children, ...rest }: ComponentProps<'td'> & { label?: string }) {
  return (
    <td {...rest} className={cx('block align-top md:table-cell md:py-2.5 md:pr-4 md:last:pr-0', className)}>
      {label && <span className="mr-2 text-sm text-muted md:hidden">{label}</span>}{children}
    </td>
  );
}
