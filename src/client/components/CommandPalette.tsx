import { useModal } from '../lib/modal';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';

export interface PaletteItem { id: string; label: string; hint?: string; run: () => void }

/** Ctrl+K palette: type to filter, arrows to move, Enter to run, Escape to close. */
export function CommandPalette({ items, onClose }: { items: PaletteItem[]; onClose: () => void }) {
  const modalRef = useModal<HTMLDivElement>(onClose);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const listRef = useRef<HTMLUListElement>(null);
  const shown = items.filter((i) => words.every((w) => `${i.label} ${i.hint ?? ''}`.toLowerCase().includes(w)));

  useEffect(() => { setIndex(0); }, [query]);

  useEffect(() => { listRef.current?.children[index]?.scrollIntoView({ block: 'nearest' }); }, [index]);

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
          placeholder="Find a project, run, page or setting…" aria-label="Command"
          role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={shown[index] && `palette-${shown[index].id}`}
          className="w-full border-b border-line bg-transparent px-4 py-3 text-base outline-none" />
        <ul ref={listRef} id="palette-list" role="listbox" aria-label="Results" className="max-h-80 overflow-auto py-1">
          {shown.map((item, i) => (
            // Not on mouseenter: scrolling with the arrow keys moves rows under a mouse that rests.
            <li key={item.id} id={`palette-${item.id}`} role="option" aria-selected={i === index} onMouseMove={() => setIndex(i)} onClick={() => { onClose(); item.run(); }}
              className={`flex w-full cursor-pointer items-center justify-between gap-4 px-4 py-2 text-left ${i === index ? 'bg-hover' : ''}`}>
              <span className="min-w-0 truncate">{item.label}</span>
              {item.hint && <span className="max-w-[50%] shrink-0 truncate text-sm text-muted">{item.hint}</span>}
            </li>
          ))}
        </ul>
        {shown.length === 0 && <p role="status" className="px-4 pb-4 text-muted">Nothing matches.</p>}
      </div>
    </div>
  );
}
