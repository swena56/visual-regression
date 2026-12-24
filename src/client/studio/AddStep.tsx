import { useMemo, useState, type RefObject } from 'react';
import { Input, Popover, cx } from '../ui';
import { STEP_CATALOG, type StepType } from '../../shared/steps';

const GROUPS = [...new Set(STEP_CATALOG.map((c) => c.group))];

/** Every kind of step, by group. Type to filter, arrows to move, Enter to add. */
function Catalogue({ onAdd }: { onAdd: (type: StepType) => void }) {
  const [query, setQuery] = useState('');
  const [at, setAt] = useState(0);
  const q = query.trim().toLowerCase();
  const shown = useMemo(() => GROUPS.flatMap((g) => STEP_CATALOG.filter((c) => c.group === g && (!q || `${c.label} ${c.type} ${c.group}`.toLowerCase().includes(q)))), [q]);
  const move = (to: number) => {
    const next = Math.max(0, Math.min(to, shown.length - 1));
    setAt(next);
    document.getElementById(`add-step-${shown[next]?.type}`)?.scrollIntoView({ block: 'nearest' });
  };
  return (
    <div className="flex max-h-[60dvh] w-72 flex-col">
      <Input autoFocus value={query} placeholder="Search steps" aria-label="Search steps" className="m-1"
        onChange={(e) => { setQuery(e.target.value); setAt(0); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); move(at + 1); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); move(at - 1); }
          else if (e.key === 'Enter' && shown[at]) { e.preventDefault(); onAdd(shown[at].type); }
        }} />
      <div className="min-h-0 flex-1 overflow-auto">
        {shown.map((c, k) => (
          <div key={c.type}>
            {shown[k - 1]?.group !== c.group && <div className="px-2.5 pb-1 pt-2 text-xs font-medium text-muted">{c.group}</div>}
            <button id={`add-step-${c.type}`} type="button" onClick={() => onAdd(c.type)} onMouseMove={() => setAt(k)}
              className={cx('ctl block w-full rounded-md px-2.5 py-1 text-left', k === at && 'bg-hover')}>{c.label}</button>
          </div>
        ))}
        {shown.length === 0 && <p className="px-2.5 py-2 text-sm text-muted">No step matches “{query}”.</p>}
      </div>
    </div>
  );
}

/** `buttonBox` holds the button, so that the "/" key can press it. */
export function AddStep({ onAdd, buttonBox }: { onAdd: (type: StepType) => void; buttonBox: RefObject<HTMLSpanElement | null> }) {
  return (
    <span ref={buttonBox} className="contents">
      <Popover icon="plus" label="Add step" title="Add step (/)" panel={(close) => <Catalogue onAdd={(t) => { onAdd(t); close(); }} />} />
    </span>
  );
}
