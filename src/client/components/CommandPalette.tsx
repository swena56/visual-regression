import { useModal } from '../lib/modal';
import { useEffect, useState, type KeyboardEvent } from 'react';

export interface PaletteItem { id: string; label: string; hint?: string; run: () => void }

/** Ctrl+K palette: type to filter, arrows to move, Enter to run, Escape to close. */
export function CommandPalette({ items, onClose }: { items: PaletteItem[]; onClose: () => void }) {
  const modalRef = useModal<HTMLDivElement>(onClose);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const q = query.trim().toLowerCase();
  const shown = items.filter((i) => !q || `${i.label} ${i.hint ?? ''}`.toLowerCase().includes(q));

  useEffect(() => { setIndex(0); }, [query]);

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setIndex((i) => Math.min(shown.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setIndex((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Enter') { const item = shown[index]; if (item) { onClose(); item.run(); } }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-3 pt-24" onMouseDown={onClose}>
      <div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Command palette" onMouseDown={(e) => e.stopPropagation()}
        className="w-full max-w-lg overflow-hidden rounded-xl bg-raised shadow-2xl">
        <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={onKey}
          placeholder="Jump to a page or change a setting…" aria-label="Command"
          className="w-full border-b border-line bg-transparent px-4 py-3 text-base outline-none" />
        <ul className="max-h-80 overflow-auto py-1">
          {shown.map((item, i) => (
            <li key={item.id}>
              <button onMouseEnter={() => setIndex(i)} onClick={() => { onClose(); item.run(); }}
                className={`flex w-full items-center justify-between gap-4 px-4 py-2 text-left ${i === index ? 'bg-hover' : ''}`}>
                <span>{item.label}</span>
                {item.hint && <span className={"truncate text-sm text-muted"}>{item.hint}</span>}
              </button>
            </li>
          ))}
          {shown.length === 0 && <li className="px-4 py-3 text-muted">No matching command.</li>}
        </ul>
      </div>
    </div>
  );
}
