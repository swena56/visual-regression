import { useEffect, useRef, useState, type RefObject } from 'react';

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';
/** Open dialogs, the topmost last. Only that one holds the focus. */
const open: HTMLElement[] = [];

/** True while any dialog, sheet or menu is open: page shortcuts must do nothing then. */
export const modalOpen = () => open.length > 0;

/**
 * Keyboard focus for a dialog: it moves in when the dialog opens, Tab stays inside, and it returns to where it was
 * when the dialog closes. Put the returned ref on the dialog together with tabIndex={-1}.
 * With `onEscape`, Escape closes the topmost dialog and goes no further.
 */
export function useModal<T extends HTMLElement>(onEscape?: () => void): RefObject<T | null> {
  const ref = useRef<T>(null);
  // Read while rendering: a field with autoFocus has already taken the focus when effects run.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const escape = useRef(onEscape);
  escape.current = onEscape;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    open.push(el);
    if (!el.contains(document.activeElement)) el.focus();
    const onKey = (e: KeyboardEvent) => {
      if (open.at(-1) !== el) return;
      if (e.key === 'Escape' && escape.current) { e.preventDefault(); e.stopImmediatePropagation(); escape.current(); return; }
      if (e.key !== 'Tab') return;
      const items = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.getClientRects().length > 0);
      if (!items.length) { e.preventDefault(); return; }
      const at = document.activeElement;
      const inside = el.contains(at) && at !== el;
      if (e.shiftKey ? !inside || at === items[0] : !inside || at === items.at(-1)) {
        e.preventDefault();
        (e.shiftKey ? items.at(-1)! : items[0]).focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      open.splice(open.indexOf(el), 1);
      // Unless whatever closed the dialog has put the focus somewhere on purpose.
      const now = document.activeElement;
      if (opener?.isConnected && (!now || now === document.body || el.contains(now))) opener.focus();
    };
  }, [opener]);
  return ref;
}
