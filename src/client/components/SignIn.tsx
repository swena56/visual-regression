import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';

export interface Session { authRequired: boolean; actor: string | null; role: string | null }

/** Shown when the server requires an API token and this browser has none yet. */
export function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [token, setToken] = useState('');
  const [error, setError] = useState<string | null>(null);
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
    <div className="flex h-full items-center justify-center p-6">
      <form onSubmit={submit} className="w-full max-w-sm space-y-3 rounded-lg border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <h1 className="text-lg font-semibold">Sign in</h1>
        <p className="text-sm text-slate-500">Paste an API token. An administrator creates tokens in the Access page, or with <code>npm run token</code>.</p>
        <input type="password" autoFocus value={token} onChange={(e) => setToken(e.target.value)} placeholder="vrt_…"
          className="mono w-full rounded border border-slate-300 bg-transparent px-3 py-2 text-sm dark:border-slate-700" />
        {error && <p className="text-sm text-red-600">{error}</p>}
        <button disabled={busy || token.trim().length < 10} className="w-full rounded bg-blue-600 px-3 py-2 text-sm font-semibold text-white disabled:opacity-40">
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}
