import type { ReactNode } from 'react';
import { plural } from '../lib/format';
import { Button, Menu, Popover } from '../ui';
import { ineligibleReason, type CaptureRow } from './model';

/** The decision on the open capture, or on all selected ones. The only place with these actions. */
export function DecisionBar({ phone, info, selected, eligible, isNew, blocked, outside, onClear, onReject, onDefer, onApprove, onPromote }: {
  phone: boolean;
  /** Shown while nothing is selected. */
  info: ReactNode;
  /** How many captures are selected; 0 means the actions apply to the open one. */
  selected: number;
  eligible: number; isNew: number; blocked: CaptureRow[];
  /** Selected captures that are not in the list shown now. */
  outside: number;
  onClear: () => void; onReject: () => void; /** Left out where no capture is open. */ onDefer?: () => void; onApprove: () => void; onPromote: (approveFirst: boolean) => void;
}) {
  const why = eligible === 0 && blocked.length ? `Cannot be promoted: ${ineligibleReason(blocked[0])}` : undefined;
  return (
    <div role="group" aria-label="Decision" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-line px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
      <div className="flex min-w-0 flex-1 basis-60 flex-wrap items-center gap-x-3 text-sm text-muted">
        {selected > 0 ? (
          <>
            <span className="font-medium text-fg">applies to {selected} selected</span>
            {eligible > 0 && <span>{[isNew && plural(isNew, 'new reference'), eligible - isNew && plural(eligible - isNew, 'update')].filter(Boolean).join(', ')}</span>}
            {blocked.length > 0 && (
              <Popover size="sm" variant="ghost" className="text-warn" label={`${blocked.length} cannot be promoted`} panel={() => (
                <ul className="max-w-sm space-y-1 p-2 text-sm">{blocked.slice(0, 20).map((r) => <li key={r.id}>{r.scenario_name} · {r.key} ({r.viewport}): {ineligibleReason(r)}</li>)}{blocked.length > 20 && <li className="text-muted">and {blocked.length - 20} more</li>}</ul>
              )} />
            )}
            {outside > 0 && <span className="text-warn">{outside} not in this list</span>}
            <Button size="sm" variant="link" onClick={onClear}>Clear</Button>
          </>
        ) : info}
      </div>
      <div className="flex flex-1 items-center justify-end gap-1.5 md:flex-none md:gap-2">
        <Button variant="danger-quiet" onClick={onReject} title="Reject change (r)">Reject</Button>
        {onDefer && <Button variant="ghost" onClick={onDefer} title="Decide later: go to the next unreviewed capture (d)">Defer</Button>}
        <Button onClick={onApprove} title="Approve change (a)">Approve</Button>
        <span className="flex gap-px">
          <Button variant="primary" onClick={() => onPromote(false)} disabled={!eligible} title={why ?? 'Promote to reference (p)'} className="rounded-r-none">{phone ? 'Promote' : 'Promote to reference'}</Button>
          <Menu variant="primary" iconOnly="chevronDown" label="More ways to promote" disabled={!eligible} className="rounded-l-none"
            items={[{ label: 'Approve and promote', keys: phone ? undefined : 'Shift P', onSelect: () => onPromote(true) }]} />
        </span>
      </div>
    </div>
  );
}
