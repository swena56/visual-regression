import { useEffect, useRef, useState } from 'react';
import type { FailureAdvice } from '../../shared/advice';
import { api } from '../lib/api';
import { Button, Notice } from '../ui';

type Result = { ok: true; title: string; url: string; status: number | null; ms: number } | { ok: false; message: string; advice: FailureAdvice | null };

/** Opens an address with the browser that will test it. Only informs: what it finds never stands in the way of saving. */
export function CheckAddress({ name, address, anyCertificate, onAnyCertificate }: {
  name: string; address: string; anyCertificate: boolean; onAnyCertificate: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef('');
  // An answer about something else than what is typed now is worse than none.
  useEffect(() => { latest.current = `${address} ${anyCertificate}`; setResult(null); setError(null); }, [address, anyCertificate]);

  const check = async () => {
    const about = latest.current;
    setBusy(true); setResult(null); setError(null);
    try {
      const r = await api<Result>('/api/check-address', { body: { address: address.trim(), ignoreCertificateErrors: anyCertificate } });
      if (latest.current === about) setResult(r);
    } catch (err) { if (latest.current === about) setError((err as Error).message); } finally { setBusy(false); }
  };
  const errorPage = result?.ok && result.status !== null && result.status >= 400;
  return (
    <div className="space-y-2">
      <Button size="sm" type="button" disabled={busy || !address.trim()} onClick={check}>{busy ? 'Checking…' : 'Check address'}<span className="sr-only"> of {name || 'the new environment'}</span></Button>
      <div role="status">
        {error && <Notice tone="warn">{error}</Notice>}
        {result?.ok && <Notice tone={errorPage ? 'warn' : 'ok'}>{errorPage ? `The site answered with error ${result.status}` : 'The site opened'}{result.title && <>: “{result.title}”</>}, in {(result.ms / 1000).toFixed(1)} s.
          {result.url.replace(/\/$/, '') !== address.trim().replace(/\/$/, '') && <span className="block break-all">It led on to {result.url}</span>}</Notice>}
        {result && !result.ok && <Notice tone="warn" action={result.advice?.code === 'certificate' && !anyCertificate && <Button size="sm" type="button" onClick={onAnyCertificate} className="text-fg">Ignore certificate errors</Button>}>
          <span className="break-words">{result.message}</span>{result.advice && <span className="block">{result.advice.text}</span>}</Notice>}
      </div>
    </div>
  );
}
