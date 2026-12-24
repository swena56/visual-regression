import { useModal } from '../lib/modal';
import { useEffect, useRef, useState } from 'react';
import { Button, Field, Input, Textarea } from '../ui';

/**
 * In-app replacements for window.confirm and window.prompt. Call `confirmDialog` or `promptDialog`
 * from anywhere; they resolve when the person answers. `<DialogHost />` (mounted once in App) renders them.
 * Enter confirms, Escape cancels, and page keyboard shortcuts are held back while a dialog is open.
 */
interface BaseOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Red confirm button, for deletions and other destructive actions. */
  danger?: boolean;
}
export interface PromptOptions extends BaseOptions {
  label?: string;
  defaultValue?: string;
  placeholder?: string;
  /** Multi-line comment field (Ctrl+Enter or Enter confirms). */
  multiline?: boolean;
  /** Confirm stays disabled while the value is blank. */
  required?: boolean;
  /** Confirm stays disabled until exactly this is typed, for deletions that cannot be undone. */
  match?: string;
}

type Request =
  | { kind: 'confirm'; opts: BaseOptions; resolve: (v: boolean) => void }
  | { kind: 'prompt'; opts: PromptOptions; resolve: (v: string | null) => void };

let push: ((r: Request) => void) | null = null;
const pending: Request[] = [];

function enqueue(r: Request) {
  if (push) push(r);
  else pending.push(r);
}

export function confirmDialog(opts: BaseOptions): Promise<boolean> {
  return new Promise((resolve) => enqueue({ kind: 'confirm', opts, resolve }));
}

export function promptDialog(opts: PromptOptions): Promise<string | null> {
  return new Promise((resolve) => enqueue({ kind: 'prompt', opts, resolve }));
}

export function DialogHost() {
  const [queue, setQueue] = useState<Request[]>([]);
  useEffect(() => {
    push = (r) => setQueue((q) => [...q, r]);
    if (pending.length) setQueue((q) => [...q, ...pending.splice(0)]);
    return () => { push = null; };
  }, []);
  const current = queue[0];
  if (!current) return null;
  const done = () => setQueue((q) => q.slice(1));
  return <DialogView key={queueKey(current)} req={current} onDone={done} />;
}

const keys = new WeakMap<Request, number>();
let seq = 0;
function queueKey(r: Request) {
  if (!keys.has(r)) keys.set(r, ++seq);
  return keys.get(r)!;
}

function DialogView({ req, onDone }: { req: Request; onDone: () => void }) {
  const modalRef = useModal<HTMLDivElement>();
  const { opts } = req;
  const p = req.kind === 'prompt' ? req.opts : null;
  const [value, setValue] = useState(p?.defaultValue ?? '');
  const fieldRef = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  const canConfirm = (!p?.required || value.trim().length > 0) && (p?.match === undefined || value.trim() === p.match.trim());

  const finish = (ok: boolean) => {
    if (req.kind === 'confirm') req.resolve(ok);
    else req.resolve(ok ? value : null);
    onDone();
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;
  const canRef = useRef(canConfirm);
  canRef.current = canConfirm;

  useEffect(() => {
    if (fieldRef.current) { fieldRef.current.focus(); fieldRef.current.select(); }
    else okRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      // Keep page shortcuts (review keys, Ctrl+K) from acting behind the dialog.
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); finishRef.current(false); return; }
      if (e.key === 'Enter' && !e.isComposing) {
        const t = e.target as HTMLElement;
        if (t.tagName === 'BUTTON') return; // a focused button keeps its own Enter (Cancel cancels)
        if (t.tagName === 'TEXTAREA' && e.shiftKey) return; // Shift+Enter: new line
        e.preventDefault();
        if (canRef.current) finishRef.current(true);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-black/45 p-4 pt-[14vh]"
      onMouseDown={(e) => { if (e.target === e.currentTarget) finish(false); }}>
      <div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="vr-dialog-title" className="w-full max-w-md rounded-xl bg-raised p-5 shadow-2xl outline-none">
        <h2 id="vr-dialog-title" className="text-lg font-semibold">{opts.title}</h2>
        {opts.message && <p className="mt-1.5 whitespace-pre-line text-muted">{opts.message}</p>}
        {p && (
          <Field label={p.label ?? opts.title} className="mt-4">
            {p.multiline
              ? <Textarea ref={fieldRef} rows={3} value={value} placeholder={p.placeholder} onChange={(e) => setValue(e.target.value)} />
              : <Input ref={fieldRef} value={value} placeholder={p.placeholder} onChange={(e) => setValue(e.target.value)} />}
          </Field>
        )}
        <div className="mt-5 flex items-center justify-end gap-2">
          <Button onClick={() => finish(false)} title="Esc">{opts.cancelLabel ?? 'Cancel'}</Button>
          <Button ref={okRef} variant={opts.danger ? 'danger' : 'primary'} onClick={() => finish(true)} disabled={!canConfirm} title="Enter">{opts.confirmLabel ?? 'OK'}</Button>
        </div>
      </div>
    </div>
  );
}
