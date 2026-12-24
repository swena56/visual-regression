import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';
import { Button, buttonClass, cx, Field, Input, Notice } from '../ui';

export interface Session {
  authRequired: boolean; actor: string | null; role: string | null; expiresAt?: string | null;
  sso?: { enabled: boolean; loginUrl: string | null };
}

/** Takes a single sign-on error from the URL (?sso_error=...) once, and removes it from the address bar. */
function takeSsoError(): string | null {
  const params = new URLSearchParams(window.location.search);
  const e = params.get('sso_error');
  if (!e) return null;
  params.delete('sso_error');
  const q = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${q ? `?${q}` : ''}${window.location.hash}`);
  return e;
}

/** Shown when the server requires sign-in and this browser has no session yet. */
export function SignIn({ onSignedIn, sso }: { onSignedIn: () => void; sso?: Session['sso'] }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { const e = takeSsoError(); if (e) setError(e); }, []);
  const ssoHref = sso?.enabled && sso.loginUrl
    ? `${sso.loginUrl}?returnTo=${encodeURIComponent(`/${window.location.hash || ''}`)}`
    : null;
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      await api('/api/session', { body: { token: token.trim() } });
      setToken('');
      onSignedIn();
    } catch (err) {
      setError(err instanceof ApiError ? (err.body?.message ?? err.message) : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="flex h-full flex-col items-center justify-center gap-5 bg-surface p-4">
      <div className="flex items-center gap-2.5">
        <img src="/favicon.svg" alt="" width={28} height={28} />
        <span className="text-lg font-semibold">Visual Regression</span>
      </div>
      <form onSubmit={submit} className="w-full max-w-sm space-y-4 rounded-xl bg-raised p-6 shadow-sm">
        <h1 className="text-lg font-semibold">Sign in</h1>
        {ssoHref && (
          <>
            <a href={ssoHref} className={cx(buttonClass('primary'), 'w-full')}>Sign in with single sign-on</a>
            <p className="text-center text-sm text-muted">or use an API token</p>
          </>
        )}
        <Field label="API token" hint={<>An administrator creates tokens on the Access page, or with <code>npm run token</code>.</>}>
          <Input type="password" autoFocus value={token} onChange={(e) => setToken(e.target.value)} placeholder="vrt_…" className="mono" />
        </Field>
        {error && <Notice tone="bad">{error}</Notice>}
        <Button variant={ssoHref ? 'secondary' : 'primary'} disabled={busy || token.trim().length < 10} className="w-full">{busy ? 'Signing in…' : 'Sign in'}</Button>
      </form>
    </main>
  );
}
