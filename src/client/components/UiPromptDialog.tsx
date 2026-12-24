import { useModal } from '../lib/modal';
import { useEffect, useRef, useState } from 'react';
import { api, ApiError, artifactUrl } from '../lib/api';

interface UiPromptResult { mode: 'template' | 'ai'; prompt: string; model?: string; fallbackReason?: string; cachedAt?: string; cachedBy?: string }
interface AiStatus { available: boolean; model: string; dailyLimit: number; usedToday: number; allowed: boolean }

/**
 * Builds a UI clean-up prompt for a capture, ready to paste into a coding agent.
 * "Analyze with Claude" sends the screenshot to Claude on the server; the quick prompt is built from metadata.
 */
export function UiPromptDialog({ captureId, title, screenshotSha, onClose }: {
  captureId: string; title: string; screenshotSha: string | null; onClose: () => void;
}) {
  const modalRef = useModal<HTMLDivElement>();
  const [ai, setAi] = useState<AiStatus | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [result, setResult] = useState<UiPromptResult | null>(null);
  const [busy, setBusy] = useState<'template' | 'ai' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadAi = () => api<AiStatus>('/api/ai').then(setAi)
    .catch(() => setAi({ available: false, model: '', dailyLimit: 0, usedToday: 0, allowed: false }));

  const run = async (mode: 'template' | 'ai', refresh = false) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy(mode);
    setError(null);
    setCopied(false);
    try {
      setResult(await api<UiPromptResult>(`/api/captures/${captureId}/ui-prompt`, { body: { mode, refresh }, signal: ctrl.signal }));
      if (mode === 'ai') void loadAi();
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setError(e instanceof ApiError ? (e.body?.message ?? e.message) : String(e));
    } finally {
      if (abortRef.current === ctrl) { abortRef.current = null; setBusy(null); }
    }
  };

  /** Stops waiting for Claude. The request may still finish on the server and be cached and counted. */
  const cancel = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(null);
  };

  useEffect(() => {
    void loadAi();
    void run('template');
    return () => abortRef.current?.abort();
    // Once per capture: `run` is a new function on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [captureId]);

  const aiDisabledReason = !ai ? 'Checking…'
    : !ai.allowed ? 'Claude analysis needs the editor, reviewer or admin role'
    : !ai.available ? (ai.dailyLimit === 0 ? 'Claude analysis is turned off on this server (AI_DAILY_LIMIT=0)' : 'Set ANTHROPIC_API_KEY (or AI_ASSIST=true after ant auth login) on the server to enable')
    : !screenshotSha ? 'This capture has no screenshot'
    : null;
  const atLimit = !!ai && ai.usedToday >= ai.dailyLimit;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const copy = async () => {
    if (!result) return;
    await navigator.clipboard.writeText(result.prompt);
    setCopied(true);
  };

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/50 p-6" ref={modalRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label="UI clean-up prompt"
      onMouseDown={onClose}>
      <div className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-lg bg-white shadow-2xl dark:bg-slate-900" onMouseDown={(e) => e.stopPropagation()}>
        <header className="border-b border-slate-200 px-4 py-3 dark:border-slate-800">
          <h2 className="font-semibold">UI clean-up prompt</h2>
          <p className="text-xs text-muted">{title}. Paste the prompt into your coding agent{screenshotSha ? ' together with the screenshot' : ''}.</p>
        </header>
        <div className="flex-1 overflow-auto p-4">
          {result?.fallbackReason && (
            <p className="mb-2 rounded border border-amber-300 bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-100">
              Claude analysis did not run: {result.fallbackReason}. Showing the quick prompt instead.
            </p>
          )}
          {error && <p className="mb-2 text-xs text-red-600">{error}</p>}
          {busy === 'ai' && (
            <p className="mb-2 flex items-center gap-2 text-xs text-muted">
              Claude is looking at the screenshot. This can take a minute…
              <button onClick={cancel} className="rounded border border-slate-300 px-2 py-0.5 dark:border-slate-700">Cancel</button>
            </p>
          )}
          <textarea readOnly value={result?.prompt ?? (busy ? 'Generating…' : '')} rows={18}
            className="mono w-full resize-y rounded border border-slate-300 bg-slate-50 p-2 text-xs dark:border-slate-700 dark:bg-slate-950" />
          <p className="mt-1 text-[12px] text-muted">
            {result?.mode === 'ai'
              ? <>Written by {result.model} from the screenshot{result.cachedAt ? <> on {new Date(result.cachedAt).toLocaleString()}{result.cachedBy ? ` for ${result.cachedBy}` : ''} (saved result, no new charge). <button onClick={() => run('ai', true)} disabled={busy !== null || !!aiDisabledReason || atLimit} title={atLimit ? 'Daily limit reached' : undefined} className="text-link hover:underline disabled:opacity-40">Analyze again</button></> : '.'}</>
              : 'Quick prompt built from the capture details (no AI).'}
          </p>
          {ai && ai.available && ai.allowed && <p className="mt-1 text-[12px] text-muted">Claude analyses in the last 24 hours: {ai.usedToday} of {ai.dailyLimit}.</p>}
        </div>
        <footer className="flex flex-wrap items-center gap-2 border-t border-slate-200 p-3 dark:border-slate-800">
          {screenshotSha && <a href={artifactUrl(screenshotSha) ?? '#'} download={`${captureId}.png`} className="text-xs text-link hover:underline">Download screenshot</a>}
          <span className="flex-1" />
          <button onClick={() => run('template')} disabled={busy !== null} className="rounded border border-slate-300 px-3 py-1.5 text-sm disabled:opacity-40 dark:border-slate-700">Quick prompt</button>
          <button onClick={() => run('ai')} disabled={busy !== null || !!aiDisabledReason}
            title={aiDisabledReason ?? `Sends the screenshot to ${ai?.model} on the server (a saved result is reused)`}
            className="rounded border border-violet-400 px-3 py-1.5 text-sm text-violet-700 disabled:opacity-40 dark:text-violet-300">
            Analyze with Claude
          </button>
          <button onClick={copy} disabled={!result} className="rounded bg-blue-600 px-3 py-1.5 text-sm text-white disabled:opacity-40">{copied ? 'Copied' : 'Copy prompt'}</button>
        </footer>
      </div>
    </div>
  );
}
