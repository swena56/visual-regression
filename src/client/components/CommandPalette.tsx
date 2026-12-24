import { useModal } from '../lib/modal';
import { useEffect, useState, type KeyboardEvent } from 'react';

export interface PaletteItem { id: string; label: string; hint?: string; run: () => void }

/** Ctrl+K palette: type to filter, arrows to move, Enter to run, Escape to close. */
export function CommandPalette({ items, onClose }: { items: PaletteItem[]; onClose: () => void }) {
  const modalRef = useModal<HTMLDivElement>();
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const q = query.trim().toLowerCase();
  const shown = items.filter((i) => !q || `${i.label} ${i.hint ?? ''}`.toLowerCase().includes(q));

  useEffect(() => { setIndex(0); }, [query]);

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setIndex((i) => Math.min(shown.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setIndex((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') { const item = shown[index]; if (item) { onClose(); item.run(); } }
    else if (e.key === 'Escape') { onClose(); }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 pt-24" onMouseDown={onClose}>
      <div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Command palette" onMouseDown={(e) => e.stopPropagation()}
        className="w-full max-w-lg overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-slate-900">
        <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={onKey}
          placeholder="Jump to a page or change a setting…"
          className="w-full border-b border-slate-200 bg-transparent px-4 py-3 text-sm outline-none dark:border-slate-800" />
        <ul className="max-h-80 overflow-auto py-1">
          {shown.map((item, i) => (
            <li key={item.id}>
              <button onMouseEnter={() => setIndex(i)} onClick={() => { onClose(); item.run(); }}
                className={`flex w-full items-center justify-between gap-4 px-4 py-2 text-left text-sm ${i === index ? 'bg-blue-600 text-white' : 'text-slate-700 dark:text-slate-200'}`}>
                <span>{item.label}</span>
                {item.hint && <span className={`truncate text-xs ${i === index ? 'text-blue-100' : 'text-muted'}`}>{item.hint}</span>}
              </button>
            </li>
          ))}
          {shown.length === 0 && <li className="px-4 py-3 text-sm text-muted">No matching command.</li>}
        </ul>
      </div>
    </div>
  );
}
