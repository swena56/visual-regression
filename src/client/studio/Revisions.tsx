import { Button, cx, EmptyState } from '../ui';
import { CodePanel } from './CodePanel';
import type { Revision } from './model';

/** Every saved version of the script, with the chosen one next to the list. */
export function Revisions({ revisions, viewing, plain, onView, onRestore }: {
  revisions: Revision[]; viewing: { revision: number; content: string } | null; plain: boolean; onView: (rev: number) => void; onRestore: (rev: number) => void;
}) {
  if (revisions.length === 0) return <EmptyState title="No saved revisions yet">Each time you save, the version before it is kept here.</EmptyState>;
  return (
    <div className="grid min-h-0 flex-1 grid-rows-2 md:grid-cols-[20rem_minmax(0,1fr)] md:grid-rows-1">
      <ul className="overflow-auto p-2">
        {revisions.map((r) => (
          <li key={r.revision} className={cx('flex items-center gap-1 rounded-md px-2 py-1.5', viewing?.revision === r.revision && 'bg-selected')}>
            <div className="min-w-0 flex-1">
              <div><span className="font-medium">r{r.revision}</span> <span className="text-muted">{r.mode === 'visual' ? 'builder' : 'code'}</span></div>
              <div className="truncate text-sm text-muted">{new Date(r.created_at).toLocaleString()} · {r.actor}{r.comment && ` · ${r.comment}`}</div>
            </div>
            <Button size="sm" variant="ghost" onClick={() => onView(r.revision)}>View<span className="sr-only"> r{r.revision}</span></Button>
            <Button size="sm" variant="ghost" onClick={() => onRestore(r.revision)} title="Becomes a new revision">Restore<span className="sr-only"> r{r.revision}</span></Button>
          </li>
        ))}
      </ul>
      <div className="min-h-0 border-t border-line md:border-l md:border-t-0">
        {viewing ? <CodePanel plain={plain} value={viewing.content} readOnly /> : <EmptyState title="No revision is open">View one to read its script. Restoring adds it as a new revision, so nothing is lost.</EmptyState>}
      </div>
    </div>
  );
}
