import { useCallback, useRef, useState } from 'react';
import type { Spec } from './model';

interface History { past: Spec[]; future: Spec[]; lastKey: string | null; lastAt: number }
const HISTORY_LIMIT = 100;
/** Edits with the same key within this window (typing in one field) become one undo entry. */
const COALESCE_MS = 1500;

/** The scenario being edited, with undo and redo. */
export function useSpecHistory(onEdit: () => void) {
  const [spec, setSpec] = useState<Spec | null>(null);
  /** Always the newest spec, also between two edits in one event. */
  const specRef = useRef<Spec | null>(null);
  const history = useRef<History>({ past: [], future: [], lastKey: null, lastAt: 0 });
  const [size, setSize] = useState({ undo: 0, redo: 0 });

  const replaceSpec = useCallback((next: Spec | null) => { specRef.current = next; setSpec(next); }, []);
  const sync = () => setSize({ undo: history.current.past.length, redo: history.current.future.length });
  const reset = useCallback((next: Spec | null) => {
    history.current = { past: [], future: [], lastKey: null, lastAt: 0 };
    setSize({ undo: 0, redo: 0 });
    replaceSpec(next);
  }, [replaceSpec]);

  /** Applies an edit and records an undo entry. Edits sharing `coalesce` in quick succession share one entry. */
  const update = (fn: (s: Spec) => Spec, coalesce?: string) => {
    const cur = specRef.current;
    if (!cur) return;
    const next = fn(cur);
    if (next === cur) return;
    const h = history.current;
    const now = Date.now();
    if (!(coalesce && h.lastKey === coalesce && now - h.lastAt < COALESCE_MS)) {
      h.past.push(cur);
      if (h.past.length > HISTORY_LIMIT) h.past.shift();
    }
    h.future = [];
    h.lastKey = coalesce ?? null;
    h.lastAt = now;
    onEdit();
    replaceSpec(next);
    sync();
  };

  const undo = () => {
    const h = history.current;
    const cur = specRef.current;
    if (!cur || h.past.length === 0) return;
    h.future.push(cur);
    replaceSpec(h.past.pop()!);
    h.lastKey = null;
    sync();
  };

  const redo = () => {
    const h = history.current;
    const cur = specRef.current;
    if (!cur || h.future.length === 0) return;
    h.past.push(cur);
    replaceSpec(h.future.pop()!);
    h.lastKey = null;
    sync();
  };

  return { spec, replaceSpec, reset, update, undo, redo, size };
}
