import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';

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
    <div className="flex h-full flex-col items-center justify-center gap-5 bg-slate-50 p-6 dark:bg-slate-950">
      <div className="flex items-center gap-2.5">
        <img src="/favicon.svg" alt="" width={32} height={32} />
        <span className="text-lg font-semibold tracking-tight">Visual Regression</span>
      </div>
      <form onSubmit={submit} className="w-full max-w-sm space-y-3 rounded-xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <h1 className="text-base font-semibold">Sign in</h1>
        {ssoHref && (
          <>
            <a href={ssoHref} className="block w-full rounded-md bg-blue-600 px-3 py-2 text-center text-sm font-semibold text-white hover:bg-blue-700">
              Sign in with single sign-on
            </a>
            <p className="text-center text-xs text-slate-500">or use an API token</p>
          </>
        )}
        <p className="text-sm text-slate-500">Paste an API token. An administrator creates tokens in the Access page, or with <code>npm run token</code>.</p>
        <input type="password" autoFocus value={token} onChange={(e) => setToken(e.target.value)} placeholder="vrt_…"
          className="mono w-full rounded-md border border-slate-300 bg-transparent px-3 py-2 text-sm dark:border-slate-700" />
        {error && <p className="text-sm text-red-600">{error}</p>}
        <button disabled={busy || token.trim().length < 10} className={`w-full rounded-md px-3 py-2 text-sm font-semibold disabled:opacity-40 ${ssoHref ? 'border border-slate-300 hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800' : 'bg-blue-600 text-white hover:bg-blue-700'}`}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}
