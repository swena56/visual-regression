import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { confirmDialog } from '../components/Dialogs';
import { plural } from '../lib/format';
import { api, ApiError } from '../lib/api';

interface Token { id: string; name: string; role: string; created_by: string; created_at: string; last_used_at: string | null; revoked_at: string | null; expires_at: string | null; expired: boolean }
interface RetentionPreview {
  runs: number; artifacts: number; bytes: number;
  projects: { project: string; runs: number; oldest: string; newest: string }[];
  sampleRuns: { id: string; project: string; finishedAt: string }[];
}
interface Maintenance { task: 'backup' | 'retention'; enabled: boolean; intervalHours: number; keep?: number; succeeded_at: string | null; error: string | null; result: string | null }
const ROLES = ['viewer', 'editor', 'reviewer', 'admin'] as const;
const msg = (e: unknown) => (e instanceof ApiError ? (e.body?.message ?? e.message) : String(e));
const when = (s: string | null) => (s ? new Date(s).toLocaleString() : '—');

const EXPIRY: [string, string][] = [['30', '30 days'], ['90', '90 days'], ['365', '1 year'], ['', 'never']];

/** Administrators only: API tokens and retention cleanup. The server enforces the role; this page just uses it. */
export function AdminPage({ onError }: { onError: (m: string) => void }) {
  const [tokens, setTokens] = useState<Token[] | null>(null);
  const [created, setCreated] = useState<{ name: string; token: string } | null>(null);
  const [name, setName] = useState('');
  const [role, setRole] = useState<(typeof ROLES)[number]>('editor');
  const [expires, setExpires] = useState('90');
  const [preview, setPreview] = useState<RetentionPreview | null>(null);

  const load = useCallback(() => api<Token[]>('/api/tokens').then(setTokens).catch((e) => onError(msg(e))), [onError]);
  const [maintenance, setMaintenance] = useState<Maintenance[]>([]);
  useEffect(() => {
    void load();
    api<Maintenance[]>('/api/maintenance').then(setMaintenance).catch((e) => onError(msg(e)));
  }, [load, onError]);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const body = { name: name.trim(), role, ...(expires ? { expiresInDays: Number(expires) } : {}) };
      const r = await api<Token & { token: string }>('/api/tokens', { body });
      setCreated({ name: r.name, token: r.token });
      setName('');
      await load();
    } catch (err) { onError(msg(err)); }
  };

  const revoke = async (t: Token) => {
    if (!(await confirmDialog({ title: `Revoke the token "${t.name}"?`, message: 'Anything using it stops working immediately.', confirmLabel: 'Revoke token', danger: true }))) return;
    try { await api(`/api/tokens/${t.id}`, { method: 'DELETE' }); await load(); } catch (err) { onError(msg(err)); }
  };

  const retentionPreview = async () => {
    try { setPreview(await api<RetentionPreview>('/api/retention/preview', { body: {} })); } catch (err) { onError(msg(err)); }
  };

  const retentionApply = async () => {
    if (!preview) return;
    if (!(await confirmDialog({ title: `Delete ${plural(preview.runs, 'run')} and ${plural(preview.artifacts, 'image')}?`, message: 'This cannot be undone. Promoted-reference history is kept.', confirmLabel: 'Delete', danger: true }))) return;
    try {
      await api('/api/retention/apply', { body: {} });
      setPreview(null);
      await retentionPreview();
    } catch (err) { onError(msg(err)); }
  };

  return (
    <div className="h-full space-y-8 overflow-auto p-6">
      <h1 className="text-xl font-semibold">Access and retention</h1>

      <section className="space-y-3">
        <h2 className="font-semibold">API tokens</h2>
        <p className="text-sm text-muted">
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
          <label className="text-sm">Expires
            <select value={expires} onChange={(e) => setExpires(e.target.value)}
              className="ml-2 rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700 dark:bg-slate-900">
              {EXPIRY.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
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
            <thead className="bg-slate-50 text-left text-xs text-muted dark:bg-slate-900">
              <tr><th className="px-3 py-2">Name</th><th className="px-3 py-2">Role</th><th className="px-3 py-2">Created by</th><th className="px-3 py-2">Created</th><th className="px-3 py-2">Last used</th><th className="px-3 py-2">Expires</th><th className="px-3 py-2">Status</th><th /></tr>
            </thead>
            <tbody>
              {(tokens ?? []).map((t) => (
                <tr key={t.id} className="border-t border-slate-200 dark:border-slate-800">
                  <td className="px-3 py-2">{t.name}</td>
                  <td className="px-3 py-2">{t.role}</td>
                  <td className="px-3 py-2 text-muted">{t.created_by}</td>
                  <td className="px-3 py-2 text-muted">{when(t.created_at)}</td>
                  <td className="px-3 py-2 text-muted">{when(t.last_used_at)}</td>
                  <td className="px-3 py-2 text-muted">{t.expires_at ? when(t.expires_at) : 'never'}</td>
                  <td className="px-3 py-2">{t.revoked_at ? <span className="text-red-600">revoked</span> : t.expired ? <span className="text-amber-700 dark:text-amber-300">expired</span> : 'active'}</td>
                  <td className="px-3 py-2 text-right">{!t.revoked_at && <button onClick={() => revoke(t)} className="text-xs text-red-600 underline">revoke</button>}</td>
                </tr>
              ))}
              {tokens?.length === 0 && (
                <tr className="border-t border-slate-200 dark:border-slate-800">
                  <td colSpan={8} className="px-3 py-6 text-center text-muted">No tokens yet. The app runs in open local mode until the first token is created.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>

      <section className="space-y-3">
        <h2 className="font-semibold">Retention</h2>
        <p className="text-sm text-muted">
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
              ? <span className="text-muted">Nothing to clean up.</span>
              : <span>Would delete {plural(preview.runs, 'run')} and {plural(preview.artifacts, 'image')}, about {(preview.bytes / 1e6).toFixed(1)} MB.</span>}
            {preview.projects.length > 0 && (
              <table className="mt-2 text-left text-xs">
                <thead className="text-muted"><tr><th className="pr-4 font-medium">Project</th><th className="pr-4 font-medium">Runs</th><th className="font-medium">Finished between</th></tr></thead>
                <tbody>
                  {preview.projects.map((p) => (
                    <tr key={p.project}><td className="pr-4">{p.project}</td><td className="pr-4">{p.runs}</td><td className="text-muted">{when(p.oldest)} – {when(p.newest)}</td></tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </section>

      <section aria-label="Automatic tasks" className="space-y-3">
        <h2 className="font-semibold">Automatic tasks</h2>
        <ul className="space-y-2 text-sm">
          {maintenance.map((m) => (
            <li key={m.task}>
              <b>{m.task === 'backup' ? 'Backup' : 'Clean-up'}</b>{' '}
              {m.enabled
                ? <>every {plural(m.intervalHours, 'hour')}{m.keep ? `, keeping ${m.keep}` : ''}. <span className="text-muted">Last success: {when(m.succeeded_at)}{m.result ? ` (${m.result})` : ''}</span></>
                : <span className="text-muted">is off. Set <code>{m.task === 'backup' ? 'BACKUP_DIR' : 'RETENTION_INTERVAL_HOURS'}</code> on the server to turn it on.</span>}
              {m.enabled && m.error && <div role="alert" className="text-red-600">The last attempt failed: {m.error}</div>}
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted">Make a backup by hand with <code>npm run backup -- &lt;directory&gt;</code>. Restore with <code>npm run restore -- &lt;directory&gt;</code>.</p>
      </section>
    </div>
  );
}
