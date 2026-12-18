import { useEffect, useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';

interface Token { id: string; name: string; role: string; created_by: string; created_at: string; last_used_at: string | null; revoked_at: string | null }
interface RetentionPreview { runs: number; artifacts: number; bytes: number; sampleRuns: { id: string; project: string; finishedAt: string }[] }
const ROLES = ['viewer', 'editor', 'reviewer', 'admin'] as const;
const msg = (e: unknown) => (e instanceof ApiError ? (e.body?.message ?? e.message) : String(e));
const when = (s: string | null) => (s ? new Date(s).toLocaleString() : '—');

/** Administrators only: API tokens and retention cleanup. The server enforces the role; this page just uses it. */
export function AdminPage({ onError }: { onError: (m: string) => void }) {
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [name, setName] = useState('');
  const [role, setRole] = useState<(typeof ROLES)[number]>('editor');
  const [preview, setPreview] = useState<RetentionPreview | null>(null);

  const load = () => api<Token[]>('/api/tokens').then(setTokens).catch((e) => onError(msg(e)));
  useEffect(() => { void load(); }, []);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const r = await api<Token & { token: string }>('/api/tokens', { body: { name: name.trim(), role } });
      setCreated({ name: r.name, token: r.token });
      setName('');
      await load();
    } catch (err) { onError(msg(err)); }
  };

  const revoke = async (t: Token) => {
    if (!confirm(`Revoke the token "${t.name}"? Anything using it stops working immediately.`)) return;
    try { await api(`/api/tokens/${t.id}`, { method: 'DELETE' }); await load(); } catch (err) { onError(msg(err)); }
  };

  const retentionPreview = async () => {
    try { setPreview(await api<RetentionPreview>('/api/retention/preview', { body: {} })); } catch (err) { onError(msg(err)); }
  };

  const retentionApply = async () => {
    if (!preview) return;
    if (!confirm(`Delete ${preview.runs} run(s) and ${preview.artifacts} image(s)? This cannot be undone. Promoted-reference history is kept.`)) return;
    try {
      await api('/api/retention/apply', { body: {} });
      setPreview(null);
      await retentionPreview();
    } catch (err) { onError(msg(err)); }
  };

  return (
    <div className="space-y-8">
      <h1 className="text-xl font-semibold">Access and retention</h1>

      <section className="space-y-3">
        <h2 className="font-semibold">API tokens</h2>
        <p className="text-sm text-slate-500">
          Tokens sign people and CI jobs in. Roles: <b>viewer</b> reads results; <b>editor</b> manages scenarios, runs and schedules;
          <b> reviewer</b> approves captures and promotes references; <b>admin</b> manages tokens and retention.
        </p>
        <form onSubmit={create} className="flex flex-wrap items-end gap-2">
          <label className="text-sm">Name
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="ci-storefront"
              className="ml-2 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700" />
          </label>
          <label className="text-sm">Role
            <select value={role} onChange={(e) => setRole(e.target.value as (typeof ROLES)[number])}
              className="ml-2 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700 dark:bg-slate-900">
              {ROLES.map((r) => <option key={r}>{r}</option>)}
            </select>
          </label>
          <button disabled={!name.trim()} className="rounded bg-blue-600 px-3 py-1.5 text-sm text-white disabled:opacity-40">Create token</button>
        </form>
        {created && (
          <div className="rounded border border-amber-400 bg-amber-50 p-3 text-sm dark:bg-amber-950">
            <div className="font-semibold">Token for "{created.name}". Copy it now; it is not shown again.</div>
            <code className="mono mt-1 block break-all">{created.token}</code>
            <button onClick={() => setCreated(null)} className="mt-2 text-xs underline">I have copied it</button>
          </div>
        )}
        <div className="overflow-auto rounded-lg border border-slate-200 dark:border-slate-800">
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-slate-500">
              <tr><th className="px-3 py-2">Name</th><th className="px-3 py-2">Role</th><th className="px-3 py-2">Created by</th><th className="px-3 py-2">Created</th><th className="px-3 py-2">Last used</th><th className="px-3 py-2">Status</th><th /></tr>
            </thead>
            <tbody>
              {(tokens ?? []).map((t) => (
                <tr key={t.id} className="border-t border-slate-200 dark:border-slate-800">
                  <td className="px-3 py-2">{t.name}</td>
                  <td className="px-3 py-2">{t.role}</td>
                  <td className="px-3 py-2 text-slate-500">{t.created_by}</td>
                  <td className="px-3 py-2 text-slate-500">{when(t.created_at)}</td>
                  <td className="px-3 py-2 text-slate-500">{when(t.last_used_at)}</td>
                  <td className="px-3 py-2">{t.revoked_at ? <span className="text-red-600">revoked</span> : 'active'}</td>
                  <td className="px-3 py-2 text-right">{!t.revoked_at && <button onClick={() => revoke(t)} className="text-xs text-red-600 underline">revoke</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="font-semibold">Retention</h2>
        <p className="text-sm text-slate-500">
          Projects with a retention period delete finished runs older than that, and images nothing references any more.
          Runs that sourced a promoted reference are kept. Set the period in a project's settings.
        </p>
        <div className="flex items-center gap-2">
          <button onClick={retentionPreview} className="rounded border border-slate-300 px-3 py-1.5 text-sm dark:border-slate-700">Preview cleanup</button>
          {preview && preview.runs + preview.artifacts > 0 && (
            <button onClick={retentionApply} className="rounded bg-red-600 px-3 py-1.5 text-sm text-white">Delete now</button>
          )}
        </div>
        {preview && (
          <div className="text-sm">
            {preview.runs + preview.artifacts === 0
              ? <span className="text-slate-500">Nothing to clean up.</span>
              : <span>Would delete {preview.runs} run(s) and {preview.artifacts} image(s), about {(preview.bytes / 1e6).toFixed(1)} MB.</span>}
            {preview.sampleRuns.length > 0 && (
              <ul className="mt-1 list-disc pl-5 text-xs text-slate-500">
                {preview.sampleRuns.map((r) => <li key={r.id}>{r.project}: finished {when(r.finishedAt)}</li>)}
              </ul>
            )}
          </div>
        )}
        <p className="text-xs text-slate-500">Backups are made from the command line: <code>npm run backup -- &lt;directory&gt;</code>. Restore with <code>npm run restore -- &lt;directory&gt;</code>.</p>
      </section>
    </div>
  );
}
