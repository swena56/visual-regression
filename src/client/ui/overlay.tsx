import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useModal } from '../lib/modal';
import { Icon, type IconName } from '../components/Icon';
import { Button, cx, IconButton, type ButtonProps } from './controls';

/** A dialog in the middle of the screen. Escape and a press outside close it. The footer holds its actions, the main one last. */
export function Dialog({ title, label, description, wide, size = 'md', onClose, footer, children }: {
  title: ReactNode; label?: string; description?: ReactNode; wide?: boolean; size?: 'md' | 'lg' | 'xl'; onClose: () => void; footer?: ReactNode; children?: ReactNode;
}) {
  const ref = useModal<HTMLDivElement>(onClose);
  const max = wide || size === 'xl' ? 'max-w-6xl' : size === 'lg' ? 'max-w-3xl' : 'max-w-lg';
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-3 sm:p-6" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={label ?? (typeof title === 'string' ? title : undefined)}
        className={cx('flex max-h-full w-full flex-col rounded-xl bg-raised shadow-2xl outline-none', max)}>
        <header className="flex items-start gap-3 px-5 pb-3 pt-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-lg font-semibold">{title}</h2>
            {description && <div className="mt-1 text-sm text-muted">{description}</div>}
          </div>
          <IconButton icon="close" label="Close" onClick={onClose} className="-mr-1.5 -mt-1" />
        </header>
        <div className="min-h-0 flex-1 overflow-auto px-5 pb-4">{children}</div>
        {footer && <footer className="flex flex-wrap items-center justify-end gap-2 border-t border-line px-5 py-3">{footer}</footer>}
      </div>
    </div>
  );
}

/** A panel over the page: from the right, or from the bottom on a phone. */
export function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useModal<HTMLDivElement>(onClose);
  return (
    <div className="fixed inset-0 z-50 flex items-end bg-black/45 md:items-stretch md:justify-end" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title}
        className="flex max-h-[85dvh] w-full flex-col rounded-t-xl bg-raised pb-[env(safe-area-inset-bottom)] shadow-2xl outline-none md:max-h-none md:w-96 md:rounded-none">
        <header className="flex items-center justify-between gap-2 border-b border-line py-1.5 pl-4 pr-2">
          <h2 className="truncate font-semibold">{title}</h2>
          <IconButton icon="close" label="Close" onClick={onClose} />
        </header>
        <div className="min-h-0 flex-1 overflow-auto">{children}</div>
      </div>
    </div>
  );
}

function Floating({ anchor, role, label, onClose, children, onKeyDown }: {
  anchor: RefObject<HTMLElement | null>; role: 'menu' | 'dialog'; label: string; onClose: () => void; children: ReactNode; onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void;
}) {
  const ref = useModal<HTMLDivElement>(onClose);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // Next to its button, on whichever side has room, and always inside the window.
  useLayoutEffect(() => {
    const el = ref.current, a = anchor.current?.getBoundingClientRect();
    if (!el || !a) return;
    const { offsetWidth: w, offsetHeight: h } = el;
    const left = a.left + w > innerWidth - 8 ? a.right - w : a.left;
    const top = a.bottom + 4 + h > innerHeight - 8 && a.top - 4 - h > 8 ? a.top - 4 - h : Math.min(a.bottom + 4, innerHeight - 8 - h);
    setAt({ left: Math.max(8, Math.min(left, innerWidth - 8 - w)), top: Math.max(8, top) });
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!el.contains(t) && !anchor.current?.contains(t)) close.current();
    };
    const onResize = () => close.current();
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('resize', onResize);
    return () => { window.removeEventListener('pointerdown', onDown, true); window.removeEventListener('resize', onResize); };
  }, [anchor, ref]);
  return createPortal(
    <div ref={ref} tabIndex={-1} role={role} aria-label={label} onKeyDown={onKeyDown} style={at ?? { left: 0, top: 0, opacity: 0 }}
      className="fixed z-[55] max-h-[70dvh] min-w-48 max-w-[calc(100vw-1rem)] overflow-auto rounded-lg border border-line bg-raised p-1 shadow-xl outline-none">
      {children}
    </div>, document.body);
}

type TriggerProps = Omit<ButtonProps, 'onClick' | 'children' | 'ref'> & { iconOnly?: IconName; children?: ReactNode };
function Trigger({ iconOnly, label, open, setOpen, anchor, popup, children, ...rest }: TriggerProps & {
  label: string; open: boolean; setOpen: (o: boolean) => void; anchor: RefObject<HTMLButtonElement | null>; popup: 'menu' | 'dialog';
}) {
  const shared = { ref: anchor, 'aria-haspopup': popup, 'aria-expanded': open, onClick: () => setOpen(!open) } as const;
  return iconOnly ? <IconButton {...rest} {...shared} icon={iconOnly} label={label} />
    : <Button {...rest} {...shared}>{children ?? label}<Icon name="chevronDown" size={14} className="-mr-1 text-current opacity-70" /></Button>;
}

/** A button that opens a small panel with controls in it. */
export function Popover({ label, panel, ...rest }: TriggerProps & { label: string; panel: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  return (
    <>
      <Trigger {...rest} label={label} open={open} setOpen={setOpen} anchor={anchor} popup="dialog" />
      {open && <Floating anchor={anchor} role="dialog" label={label} onClose={close}
        onKeyDown={(e) => e.stopPropagation()}>{panel(close)}</Floating>}
    </>
  );
}

export type MenuEntry =
  | { heading: string }
  | 'separator'
  | {
    label: ReactNode; onSelect: () => void; disabled?: boolean; title?: string; danger?: boolean;
    /** Set for a choice: shows whether it is the current one. */
    checked?: boolean;
    /** Keyboard shortcut to show. */
    keys?: string;
  };

/** A button that opens a list of actions or choices. Arrow keys move, Enter chooses, Escape closes. */
export function Menu({ label, items, ...rest }: TriggerProps & { label: string; items: MenuEntry[] }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    // The page's own shortcuts must not act while a menu is open.
    e.stopPropagation();
    const all = [...e.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)')];
    const at = all.indexOf(document.activeElement as HTMLElement);
    const to = e.key === 'ArrowDown' ? at + 1 : e.key === 'ArrowUp' ? (at < 0 ? all.length - 1 : at - 1) : e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : null;
    if (to === null || !all.length) return;
    e.preventDefault();
    all[(to + all.length) % all.length].focus();
  };
  return (
    <>
      <Trigger {...rest} label={label} open={open} setOpen={setOpen} anchor={anchor} popup="menu" />
      {open && (
        <Floating anchor={anchor} role="menu" label={label} onClose={() => setOpen(false)} onKeyDown={onKeyDown}>
          {items.map((it, i) => (it === 'separator' ? <div key={i} role="separator" className="my-1 border-t border-line" />
            : 'heading' in it ? <div key={i} role="presentation" className="px-2.5 pb-1 pt-2 text-xs font-medium text-muted">{it.heading}</div>
              : (
                <button key={i} type="button" disabled={it.disabled} title={it.title}
                  role={it.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={it.checked}
                  onClick={() => {
                    // Focus goes back to the button first, so a dialog opened from here returns it there.
                    anchor.current?.focus();
                    setOpen(false);
                    it.onSelect();
                  }}
                  className={cx('ctl flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-base outline-none disabled:opacity-45 enabled:hover:bg-hover focus-visible:bg-hover', it.danger && 'text-bad')}>
                  {it.checked !== undefined && <span className="w-4 shrink-0">{it.checked && <Icon name="check" size={14} />}</span>}
                  <span className="min-w-0 flex-1">{it.label}</span>
                  {it.keys && <kbd className="pl-4 text-xs text-muted">{it.keys}</kbd>}
                </button>
              )))}
        </Floating>
      )}
    </>
  );
}
