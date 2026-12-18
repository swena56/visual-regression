import { useState, type FormEvent } from 'react';
import { api, ApiError } from '../lib/api';

export interface AuthProfileView {
  loginUrl: string; usernameSelector: string; passwordSelector: string;
  submitSelector?: string; successSelector?: string; username: string; passwordSet: boolean;
}

const EMPTY = { name: '', loginUrl: '/login', usernameSelector: '', passwordSelector: '', submitSelector: '', successSelector: '', username: '', password: '' };

/**
 * Reusable sign-in profiles. Passwords are encrypted on the server and never returned; scripts refer
 * to a profile by name (`authenticate` step) and the server supplies the credentials at run time.
 */
export function AuthProfiles({ projectId, profiles, onChanged, onError }: {
  projectId: string; profiles: Record<string, AuthProfileView>; onChanged: () => void; onError: (m: string) => void;
}) {
  const [form, setForm] = useState({ ...EMPTY });
  const [editingExisting, setEditingExisting] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  const edit = (name: string) => {
    const p = profiles[name];
    setForm({ ...EMPTY, name, loginUrl: p.loginUrl, usernameSelector: p.usernameSelector, passwordSelector: p.passwordSelector,
      submitSelector: p.submitSelector ?? '', successSelector: p.successSelector ?? '', username: p.username, password: '' });
    setEditingExisting(true);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const { name, password, ...rest } = form;
    const body: Record<string, unknown> = {
      ...rest,
      submitSelector: rest.submitSelector || undefined,
      successSelector: rest.successSelector || undefined,
    };
    if (password) body.password = password;
    try {
      await api(`/api/projects/${projectId}/auth-profiles/${encodeURIComponent(name)}`, { method: 'PUT', body });
      setSaved(`Saved profile "${name}"${password ? ' (password updated)' : ''}`);
      setForm({ ...EMPTY });
      setEditingExisting(false);
      onChanged();
    } catch (err) {
      onError(err instanceof ApiError ? err.message : (err as Error).message);
    }
  };

  const remove = async (name: string) => {
    if (!window.confirm(`Delete sign-in profile "${name}"? Scenarios that use it will fail until it is recreated.`)) return;
    await api(`/api/projects/${projectId}/auth-profiles/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch((e) => onError((e as Error).message));
    onChanged();
  };

  const input = 'w-full rounded border border-slate-300 bg-transparent px-2 py-1 text-xs dark:border-slate-700';
  const names = Object.keys(profiles);

  return (
    <section>
      <h2 className="mb-2 font-semibold">Sign-in profiles</h2>
      <p className="mb-2 text-xs text-slate-500">Scenarios use these with the <i>Sign in with profile</i> step. Passwords are encrypted with SECRET_KEY and never shown again.</p>
      {names.length > 0 && (
        <table className="mb-3 w-full text-left text-xs">
          <tbody>
            {names.map((n) => (
              <tr key={n} className="border-t border-slate-200 dark:border-slate-800">
                <td className="py-1.5 font-medium">{n}</td>
                <td className="mono text-slate-500">{profiles[n].loginUrl}</td>
                <td className="text-slate-500">{profiles[n].username}</td>
                <td className="text-slate-500">{profiles[n].passwordSet ? 'password stored' : 'no password'}</td>
                <td className="space-x-2 text-right">
                  <button onClick={() => edit(n)} className="text-blue-600">Edit</button>
                  <button onClick={() => remove(n)} className="text-red-600">Delete</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {saved && <p className="mb-2 text-xs text-emerald-700 dark:text-emerald-300">{saved}</p>}
      <form onSubmit={submit} className="grid grid-cols-2 gap-2 rounded-lg border border-slate-200 p-3 text-xs dark:border-slate-800">
        <label>Profile name<input required disabled={editingExisting} className={input} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
        <label>Login URL (path or full URL)<input required className={input} value={form.loginUrl} onChange={(e) => setForm({ ...form, loginUrl: e.target.value })} /></label>
        <label>Username field selector<input required className={input} value={form.usernameSelector} onChange={(e) => setForm({ ...form, usernameSelector: e.target.value })} /></label>
        <label>Password field selector<input required className={input} value={form.passwordSelector} onChange={(e) => setForm({ ...form, passwordSelector: e.target.value })} /></label>
        <label>Submit button selector (blank = Enter)<input className={input} value={form.submitSelector} onChange={(e) => setForm({ ...form, submitSelector: e.target.value })} /></label>
        <label>Success selector (optional)<input className={input} value={form.successSelector} onChange={(e) => setForm({ ...form, successSelector: e.target.value })} /></label>
        <label>Username<input required className={input} value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} /></label>
        <label>Password {editingExisting && <span className="text-slate-400">(leave blank to keep)</span>}
          <input type="password" autoComplete="new-password" required={!editingExisting} className={input} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} />
        </label>
        <div className="col-span-2 flex gap-2">
          <button className="rounded bg-blue-600 px-3 py-1.5 text-white">{editingExisting ? 'Update profile' : 'Add profile'}</button>
          {editingExisting && <button type="button" onClick={() => { setForm({ ...EMPTY }); setEditingExisting(false); }} className="rounded border border-slate-300 px-3 py-1.5 dark:border-slate-700">Cancel</button>}
        </div>
      </form>
    </section>
  );
}
