import type { ButtonHTMLAttributes, ComponentProps, KeyboardEvent, ReactNode, Ref } from 'react';
import { Icon, type IconName } from '../components/Icon';

/** Joins class names, leaving out the empty ones. */
export const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(' ');

/**
 * `primary` is the one main action of a view. `danger` confirms something that cannot be undone; `danger-quiet` leads up to it.
 */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-quiet' | 'link';
const VARIANT: Record<ButtonVariant, string> = {
  primary: 'bg-accent text-white not-disabled:hover:bg-accent-hover font-medium',
  secondary: 'border border-line-strong bg-canvas not-disabled:hover:bg-hover',
  ghost: 'not-disabled:hover:bg-hover',
  danger: 'bg-danger text-white not-disabled:hover:bg-danger-hover font-medium',
  'danger-quiet': 'text-bad not-disabled:hover:bg-bad-soft',
  link: 'text-link not-disabled:hover:underline',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> { variant?: ButtonVariant; size?: 'sm' | 'md'; icon?: IconName; ref?: Ref<HTMLButtonElement> }

export const buttonClass = (variant: ButtonVariant = 'secondary', size: 'sm' | 'md' = 'md') => cx(
  'ctl inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-md',
  size === 'sm' ? 'h-7 text-sm' : 'h-8 text-base',
  variant === 'link' ? 'px-1' : size === 'sm' ? 'px-2' : 'px-3',
  VARIANT[variant],
);

export function Button({ variant, size, icon, className, children, ...rest }: ButtonProps) {
  return (
    <button {...rest} className={cx(buttonClass(variant, size), 'disabled:opacity-45', className)}>
      {icon && <Icon name={icon} size={size === 'sm' ? 14 : 16} />}{children}
    </button>
  );
}

/** A button that shows only an icon. `label` names it for everyone who cannot see the icon, and is its tooltip. */
export function IconButton({ icon, label, title, size = 'md', variant = 'ghost', className, ...rest }: Omit<ButtonProps, 'children' | 'icon'> & { icon: IconName; label: string }) {
  return (
    <button {...rest} aria-label={label} title={title ?? label}
      className={cx('ctl ctl-square inline-flex shrink-0 items-center justify-center rounded-md disabled:opacity-40', size === 'sm' ? 'size-7' : 'size-8', VARIANT[variant], variant === 'ghost' && 'text-muted hover:text-fg', className)}>
      <Icon name={icon} size={16} />
    </button>
  );
}

const FIELD = 'ctl rounded-md border bg-canvas text-base text-fg disabled:opacity-50';
export const fieldClass = (invalid = false) => cx(FIELD, invalid ? 'border-bad-dot' : 'border-line-strong');

export function Input({ invalid, className, ...rest }: ComponentProps<'input'> & { invalid?: boolean }) {
  return <input {...rest} aria-invalid={invalid || undefined} className={cx(fieldClass(invalid), 'h-8 min-w-0 px-2', className)} />;
}
export function Textarea({ invalid, className, ...rest }: ComponentProps<'textarea'> & { invalid?: boolean }) {
  return <textarea {...rest} aria-invalid={invalid || undefined} className={cx(fieldClass(invalid), 'block px-2 py-1.5', className)} />;
}
export function Select({ invalid, className, ...rest }: ComponentProps<'select'> & { invalid?: boolean }) {
  return <select {...rest} className={cx(fieldClass(invalid), 'h-8 min-w-0 px-2', className)} />;
}

/** A label above a control, with a hint or a problem below it. */
export function Field({ label, hint, error, className, children }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <label className={cx('flex min-w-0 flex-col gap-1', className)}>
      <span className="text-sm text-muted">{label}</span>
      {children}
      {error && <span className="text-sm text-bad">{error}</span>}
      {hint && <span className="text-sm text-muted">{hint}</span>}
    </label>
  );
}

/** A checkbox (or radio button) with its label, and an explanation under it. */
export function Check({ label, hint, className, type = 'checkbox', ...rest }: Omit<ComponentProps<'input'>, 'type'> & { label: ReactNode; hint?: ReactNode; type?: 'checkbox' | 'radio' }) {
  return (
    <label className={cx('flex gap-2', hint ? 'items-start' : 'items-center', className)}>
      <input {...rest} type={type} className={cx('size-4 shrink-0', !!hint && 'mt-0.5')} />
      <span className="min-w-0">{label}{hint && <span className="block text-sm text-muted">{hint}</span>}</span>
    </label>
  );
}

/** A few alternatives next to each other, one of them chosen. */
export function Segmented<T extends string>({ label, value, options, onChange, className }: {
  label: string; value: T; onChange: (v: T) => void; className?: string;
  options: { id: T; label: ReactNode; title?: string; disabled?: boolean }[];
}) {
  return (
    <div role="group" aria-label={label} className={cx('inline-flex shrink-0 gap-0.5 rounded-lg bg-hover p-0.5', className)}>
      {options.map((o) => (
        <button key={o.id} type="button" aria-pressed={value === o.id} disabled={o.disabled} title={o.title} onClick={() => onChange(o.id)}
          className={cx('ctl inline-flex h-7 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-md px-2.5 text-sm disabled:opacity-45', value === o.id ? 'bg-canvas font-medium shadow-sm' : 'text-muted hover:text-fg')}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Tabs for the parts of one page. Left and right arrow keys move between them. Panels use `TabPanel` with the same `id`. */
export function Tabs<T extends string>({ id, label, value, tabs, onChange, className }: {
  id: string; label: string; value: T; tabs: { id: T; label: ReactNode }[]; onChange: (v: T) => void; className?: string;
}) {
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = tabs[(tabs.findIndex((t) => t.id === value) + d + tabs.length) % tabs.length];
    onChange(next.id);
    e.currentTarget.querySelector<HTMLElement>(`#${id}-tab-${next.id}`)?.focus();
  };
  return (
    <div role="tablist" aria-label={label} onKeyDown={onKey} className={cx('flex gap-5 overflow-x-auto', className)}>
      {tabs.map((t) => (
        <button key={t.id} type="button" role="tab" id={`${id}-tab-${t.id}`} aria-selected={value === t.id} aria-controls={`${id}-panel-${t.id}`} tabIndex={value === t.id ? 0 : -1} onClick={() => onChange(t.id)}
          className={cx('ctl -mb-px inline-flex h-9 shrink-0 items-center border-b-2 px-0.5 text-base focus-visible:-outline-offset-2', value === t.id ? 'border-accent font-medium' : 'border-transparent text-muted hover:text-fg')}>
          {t.label}
        </button>
      ))}
    </div>
  );
}
/** Stays mounted while hidden, so what was typed in it is not lost. */
export function TabPanel({ id, tab, active, className, children }: { id: string; tab: string; active: boolean; className?: string; children: ReactNode }) {
  return <div role="tabpanel" id={`${id}-panel-${tab}`} aria-labelledby={`${id}-tab-${tab}`} hidden={!active} className={active ? className : undefined}>{children}</div>;
}
