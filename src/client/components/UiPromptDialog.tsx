import { useEffect, useRef, useState } from 'react';
import { api, ApiError, artifactUrl } from '../lib/api';
import { Button, Dialog, Notice, Textarea } from '../ui';

interface UiPromptResult { mode: 'template' | 'ai'; prompt: string; model?: string; fallbackReason?: string; cachedAt?: string; cachedBy?: string }
interface AiStatus { available: boolean; model: string; dailyLimit: number; usedToday: number; allowed: boolean }

/**
 * Builds a UI clean-up prompt for a capture, ready to paste into a coding agent.
 * "Analyze with Claude" sends the screenshot to Claude on the server; the quick prompt is built from metadata.
 */
export function UiPromptDialog({ captureId, title, screenshotSha, onClose }: {
  captureId: string; title: string; screenshotSha: string | null; onClose: () => void;
}) {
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

  const copy = async () => {
    if (!result) return;
    await navigator.clipboard.writeText(result.prompt);
    setCopied(true);
  };

  return (
    <Dialog size="lg" title="UI clean-up prompt" description={`${title}. Paste the prompt into your coding agent${screenshotSha ? ' together with the screenshot' : ''}.`} onClose={onClose} footer={(
      <>
        {screenshotSha && <a href={artifactUrl(screenshotSha) ?? '#'} download={`${captureId}.png`} className="mr-auto text-sm text-link hover:underline">Download screenshot</a>}
        <Button variant="ghost" onClick={() => run('template')} disabled={busy !== null}>Quick prompt</Button>
        <Button onClick={() => run('ai')} disabled={busy !== null || !!aiDisabledReason} title={aiDisabledReason ?? `Sends the screenshot to ${ai?.model} on the server (a saved result is reused)`}>Analyze with Claude</Button>
        <Button variant="primary" onClick={copy} disabled={!result}>{copied ? 'Copied' : 'Copy prompt'}</Button>
      </>
    )}>
      <div className="space-y-2">
        {result?.fallbackReason && <Notice tone="warn">Claude analysis did not run: {result.fallbackReason}. Showing the quick prompt instead.</Notice>}
        {error && <Notice tone="bad">{error}</Notice>}
        {busy === 'ai' && <Notice tone="info" action={<Button size="sm" onClick={cancel}>Cancel</Button>}>Claude is looking at the screenshot. This can take a minute…</Notice>}
        <Textarea readOnly aria-label="Prompt" value={result?.prompt ?? (busy ? 'Generating…' : '')} rows={16} className="mono w-full resize-y" />
        <p className="text-sm text-muted">
          {result?.mode === 'ai'
            ? <>Written by {result.model} from the screenshot{result.cachedAt ? <> on {new Date(result.cachedAt).toLocaleString()}{result.cachedBy ? ` for ${result.cachedBy}` : ''} (saved result, no new charge). <button onClick={() => run('ai', true)} disabled={busy !== null || !!aiDisabledReason || atLimit} title={atLimit ? 'Daily limit reached' : undefined} className="text-link hover:underline disabled:opacity-45">Analyze again</button></> : '.'}</>
            : 'Quick prompt built from the capture details (no AI).'}
          {ai && ai.available && ai.allowed && ` Claude analyses in the last 24 hours: ${ai.usedToday} of ${ai.dailyLimit}.`}
        </p>
      </div>
    </Dialog>
  );
}
