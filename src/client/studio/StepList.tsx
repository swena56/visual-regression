import { useRef, type KeyboardEvent, type MouseEvent, type RefObject } from 'react';
import { cx, Menu, Tag } from '../ui';
import { Icon, type IconName } from '../components/Icon';
import type { Step } from '../../shared/steps';
import { catalogFor, idOf, summary } from './model';

const ICON: Record<string, IconName> = {
  Navigation: 'globe', Interaction: 'pointer', Waiting: 'clock', Session: 'access', Network: 'monitor', Stability: 'mask', Assertions: 'check', Capture: 'camera', Groups: 'references', Advanced: 'code',
};

/** The steps in order. Drag to reorder, or use the keyboard; each step's menu has the same actions. */
export function StepList({ listRef, steps, selected, focusId, problems, onKeyDown, onClickRow, onMoveTo, onMove, onDuplicate, onToggle, onRemove }: {
  listRef: RefObject<HTMLOListElement | null>; steps: Step[]; selected: Set<number>; focusId: number | null; problems?: Record<number, Record<string, string[]>>;
  onKeyDown: (e: KeyboardEvent) => void; onClickRow: (e: MouseEvent, i: number) => void; onMoveTo: (from: number, to: number) => void;
  onMove: (dir: -1 | 1, i: number) => void; onDuplicate: (i: number) => void; onToggle: (i: number) => void; onRemove: (i: number) => void;
}) {
  const dragFrom = useRef<number | null>(null);
  const at = steps.findIndex((s) => idOf(s) === focusId);
  const count = (i: number) => Object.values(problems?.[i] ?? {}).reduce((n, m) => n + m.length, 0);
  return (
    <>
    {/* The arrow keys move the selection, not the focus, so a screen reader would stay silent. */}
    <p role="status" className="sr-only">{at >= 0 && `Step ${at + 1} of ${steps.length}: ${summary(steps[at])}${steps[at].disabled ? ', disabled' : ''}${count(at) ? `, ${count(at)} ${count(at) === 1 ? 'problem' : 'problems'}` : ''}${selected.size > 1 ? `, ${selected.size} selected` : ''}`}</p>
    <ol ref={listRef} tabIndex={0} onKeyDown={onKeyDown} aria-label="Scenario steps" className="min-h-0 flex-1 overflow-auto px-3 pb-6 pt-3 focus-visible:-outline-offset-2 [&>li]:mx-auto [&>li]:max-w-4xl">
      {steps.map((st, i) => {
        const id = idOf(st);
        const own = problems?.[i];
        const bad = count(i);
        const isSel = selected.has(id);
        const text = summary(st);
        const label = st.type === 'useGroup' ? 'Use group' : text.split(':')[0];
        const rest = text.slice(label.length + 1).trim();
        return (
          <li key={id} data-step-id={id} draggable
            onDragStart={() => { dragFrom.current = i; }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={() => { if (dragFrom.current !== null) onMoveTo(dragFrom.current, i); dragFrom.current = null; }}
            onClick={(e) => onClickRow(e, i)}
            className={cx('mb-1.5 flex min-h-12 cursor-pointer select-none items-center gap-3 rounded-lg border py-1.5 pl-2 pr-1.5', bad ? 'border-bad-dot' : isSel ? 'border-accent' : 'border-line', isSel ? 'bg-selected' : 'bg-canvas hover:border-line-strong', focusId === id && isSel && 'ring-1 ring-inset ring-accent')}>
            <span className="tabular w-5 shrink-0 text-right text-sm text-muted">{i + 1}</span>
            {/* A capture is what a scenario is for, so it stands out among the steps that lead to it. */}
            <span className={cx('grid size-8 shrink-0 place-items-center rounded-md', st.type === 'capture' ? 'bg-accent text-white' : 'bg-hover text-muted')}><Icon name={ICON[catalogFor(st.type).group] ?? 'info'} /></span>
            {/* Not a <button>: Firefox cannot drag a row by one. */}
            <span role="button" tabIndex={-1} aria-pressed={isSel} className={cx('min-w-0 flex-1 outline-none', st.disabled && 'line-through opacity-70')}>
              <span className="block truncate" title={text}><span className="font-medium" title={catalogFor(st.type).group}>{label}</span>{rest && <span className="text-muted"> {rest}</span>}</span>
              {st.note && <span className="block truncate text-sm text-muted">{st.note}</span>}
            </span>
            {bad > 0 && <Tag tone="bad" title={Object.entries(own!).map(([f, m]) => `${f || 'step'}: ${m.join(', ')}`).join('\n')}>{bad === 1 ? '1 problem' : `${bad} problems`}</Tag>}
            {st.disabled && <Tag title="Kept in the scenario but skipped when it runs">disabled</Tag>}
            {'optional' in st && st.optional && <Tag title="If this step fails, the run logs it and continues">optional</Tag>}
            <span onClick={(e) => e.stopPropagation()}>
              <Menu size="sm" iconOnly="more" label={`Actions for step ${i + 1}`} items={[
                { label: 'Move up', keys: 'Alt ↑', disabled: i === 0, onSelect: () => onMove(-1, i) },
                { label: 'Move down', keys: 'Alt ↓', disabled: i === steps.length - 1, onSelect: () => onMove(1, i) },
                { label: 'Duplicate', keys: 'Ctrl D', onSelect: () => onDuplicate(i) },
                { label: st.disabled ? 'Enable' : 'Disable', keys: 'Ctrl /', onSelect: () => onToggle(i) },
                'separator', { label: 'Delete', keys: 'Del', danger: true, onSelect: () => onRemove(i) },
              ]} />
            </span>
          </li>
        );
      })}
      {steps.length === 0 && <li className="p-8 text-center text-muted">No steps yet. Add the first one, or press / to search for it.</li>}
    </ol>
    </>
  );
}
