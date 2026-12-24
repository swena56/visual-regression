import { useModal } from '../lib/modal';
import { useEffect, useRef, useState } from 'react';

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
  const canConfirm = !p?.required || value.trim().length > 0;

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

  const field = 'w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm dark:border-slate-700 dark:bg-slate-950';
  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center bg-slate-950/40 p-4 pt-[14vh] backdrop-blur-[1px]"
      onMouseDown={(e) => { if (e.target === e.currentTarget) finish(false); }}>
      <div ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="vr-dialog-title"
        className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-5 shadow-2xl dark:border-slate-700 dark:bg-slate-900">
        <h2 id="vr-dialog-title" className="text-base font-semibold">{opts.title}</h2>
        {opts.message && <p className="mt-1.5 whitespace-pre-line text-sm text-slate-600 dark:text-slate-300">{opts.message}</p>}
        {p && (
          <label className="mt-4 block">
            {p.label && <span className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300">{p.label}</span>}
            {p.multiline
              ? <textarea ref={fieldRef} rows={3} value={value} placeholder={p.placeholder} onChange={(e) => setValue(e.target.value)} className={field} />
              : <input ref={fieldRef} value={value} placeholder={p.placeholder} onChange={(e) => setValue(e.target.value)} className={field} />}
          </label>
        )}
        <div className="mt-5 flex items-center justify-end gap-2">
          <span className="mr-auto text-xs text-muted"><kbd>Enter</kbd> to confirm · <kbd>Esc</kbd> to cancel</span>
          <button onClick={() => finish(false)} className="rounded-md border border-slate-300 px-3 py-1.5 text-sm hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">
            {opts.cancelLabel ?? 'Cancel'}
          </button>
          <button ref={okRef} onClick={() => finish(true)} disabled={!canConfirm}
            className={`rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40 ${opts.danger ? 'bg-red-600 hover:bg-red-700' : 'bg-blue-600 hover:bg-blue-700'}`}>
            {opts.confirmLabel ?? 'OK'}
          </button>
        </div>
      </div>
    </div>
  );
}
