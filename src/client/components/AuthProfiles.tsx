import { useState, type FormEvent } from 'react';
import { confirmDialog } from './Dialogs';
import { api, ApiError } from '../lib/api';
import { plural } from '../lib/format';

export interface AuthProfileView {
  kind?: 'form' | 'cookies';
  loginUrl: string; usernameSelector: string; passwordSelector: string;
  submitSelector?: string; successSelector?: string; username: string; passwordSet: boolean;
  cookieUrl?: string; cookieNames?: string[];
}

type Kind = 'form' | 'cookies';
const EMPTY = { kind: 'form' as Kind, name: '', loginUrl: '/login', usernameSelector: '', passwordSelector: '', submitSelector: '', successSelector: '', username: '', password: '', curl: '' };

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
  // The form stays closed until someone adds or edits a profile; a project with no profiles starts open.
  const [open, setOpen] = useState(false);
  const close = () => { setForm({ ...EMPTY }); setEditingExisting(false); setOpen(false); };

  const edit = (name: string) => {
    const p = profiles[name];
    setForm({ ...EMPTY, kind: p.kind ?? 'form', name, loginUrl: p.loginUrl, usernameSelector: p.usernameSelector, passwordSelector: p.passwordSelector,
      submitSelector: p.submitSelector ?? '', successSelector: p.successSelector ?? '', username: p.username, password: '' });
    setSaved(null);
    setEditingExisting(true);
    setOpen(true);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const { name, password, curl, ...rest } = form;
    const body: Record<string, unknown> = rest.kind === 'cookies'
      ? { kind: 'cookies', loginUrl: rest.loginUrl || '/', successSelector: rest.successSelector || undefined }
      : { ...rest, submitSelector: rest.submitSelector || undefined, successSelector: rest.successSelector || undefined };
    if (password && rest.kind === 'form') body.password = password;
    if (curl.trim() && rest.kind === 'cookies') body.curl = curl;
    try {
      const res = await api<{ cookieNames?: string[] }>(`/api/projects/${projectId}/auth-profiles/${encodeURIComponent(name)}`, { method: 'PUT', body });
      setSaved(rest.kind === 'cookies'
        ? `Saved session profile "${name}"${curl.trim() ? ` with ${res.cookieNames?.length ?? 0} cookies (${(res.cookieNames ?? []).slice(0, 6).join(', ')}${(res.cookieNames?.length ?? 0) > 6 ? ', …' : ''})` : ''}`
        : `Saved profile "${name}"${password ? ' (password updated)' : ''}`);
      close();
      onChanged();
    } catch (err) {
      onError(err instanceof ApiError ? (err.body?.message ?? err.message) : (err as Error).message);
    }
  };

  const remove = async (name: string) => {
    if (!(await confirmDialog({ title: `Delete sign-in profile "${name}"?`, message: 'Scenarios that use it will fail until it is recreated.', confirmLabel: 'Delete profile', danger: true }))) return;
    await api(`/api/projects/${projectId}/auth-profiles/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch((e) => onError((e as Error).message));
    onChanged();
  };

  const input = 'mt-1 w-full rounded border border-slate-300 bg-transparent px-2 py-1 text-xs dark:border-slate-700';
  const names = Object.keys(profiles);
  const set = (k: keyof typeof EMPTY) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  const isSession = form.kind === 'cookies';
  const kindBtn = (k: Kind, label: string) => (
    <button type="button" role="radio" aria-checked={form.kind === k} disabled={editingExisting && form.kind !== k}
      onClick={() => setForm({ ...form, kind: k, loginUrl: k === 'cookies' ? (form.loginUrl === '/login' ? '/' : form.loginUrl) : (form.loginUrl === '/' ? '/login' : form.loginUrl) })}
      className={`px-3 py-1 disabled:opacity-40 ${form.kind === k ? 'bg-blue-600 text-white' : 'hover:bg-slate-100 dark:hover:bg-slate-800'}`}>{label}</button>
  );

  return (
    <section>
      <h2 className="mb-2 font-semibold">Sign-in profiles</h2>
      <p className="mb-2 text-xs text-slate-500">
        Scenarios use these with the <i>Sign in with profile</i> step. Fill a login form, or paste a cURL command copied from a signed-in
        browser to reuse its session cookies. Passwords and cookies are encrypted with SECRET_KEY and never shown again.
      </p>
      {names.length > 0 && (
        <div className="mb-3 overflow-hidden rounded-lg border border-slate-200 dark:border-slate-800">
          <table className="w-full text-left text-xs">
            <tbody>
              {names.map((n) => {
                const p = profiles[n];
                const session = p.kind === 'cookies';
                return (
                  <tr key={n} className="border-t border-slate-200 first:border-t-0 dark:border-slate-800">
                    <td className="px-3 py-2 font-medium">{n}</td>
                    <td className="px-3 py-2"><span className="rounded bg-slate-100 px-1.5 py-0.5 text-slate-600 dark:bg-slate-800 dark:text-slate-300">{session ? 'session cookies' : 'login form'}</span></td>
                    <td className="mono px-3 py-2 text-slate-500">{session ? p.cookieUrl : p.loginUrl}</td>
                    <td className="px-3 py-2 text-slate-500">{session ? plural(p.cookieNames?.length ?? 0, 'cookie') : p.username}</td>
                    <td className="space-x-3 px-3 py-2 text-right">
                      <button onClick={() => edit(n)} className="text-blue-600 hover:underline dark:text-blue-400">Edit</button>
                      <button onClick={() => remove(n)} className="text-red-600 hover:underline dark:text-red-400">Delete</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {saved && <p className="mb-2 text-xs text-emerald-700 dark:text-emerald-300">{saved}</p>}
      {!open && names.length > 0 && (
        <button onClick={() => { setSaved(null); setOpen(true); }} className="rounded border border-slate-300 px-3 py-1.5 text-xs hover:bg-slate-50 dark:border-slate-700 dark:hover:bg-slate-800">Add profile</button>
      )}
      {(open || names.length === 0) && <form onSubmit={submit} className="grid grid-cols-2 gap-x-3 gap-y-2.5 rounded-lg border border-slate-200 p-3 text-xs dark:border-slate-800">
        <div className="col-span-2 flex flex-wrap items-center gap-3">
          <span className="font-medium">{editingExisting ? `Edit "${form.name}"` : 'New profile'}</span>
          <div role="radiogroup" aria-label="Profile type" className="flex overflow-hidden rounded-md border border-slate-300 dark:border-slate-700">
            {kindBtn('form', 'Login form')}
            {kindBtn('cookies', 'Paste cURL')}
          </div>
        </div>
        <label>Profile name<input required disabled={editingExisting} className={input} value={form.name} onChange={set('name')} /></label>
        {isSession ? (
          <>
            <label>Check URL (path or full URL, used with the success selector)<input className={input} value={form.loginUrl} onChange={set('loginUrl')} placeholder="/" /></label>
            <label className="col-span-2">cURL command {editingExisting && <span className="text-slate-500">(leave blank to keep the stored cookies)</span>}
              <textarea required={!editingExisting} rows={4} spellCheck={false} className={`${input} mono`} value={form.curl} onChange={set('curl')}
                placeholder={"curl 'https://app.example.com/dashboard' -H 'cookie: session=…'"} />
              <span className="mt-1 block text-slate-500">
                In the browser's developer tools, open Network, right-click a request to your app, and choose Copy as cURL. Only the cookies are kept,
                for the host the request went to. Other headers, such as Authorization, are not replayed. Sessions expire: paste a fresh command when runs start failing.
              </span>
            </label>
            <label>Success selector (optional, recommended)<input className={input} value={form.successSelector} onChange={set('successSelector')} placeholder="[data-testid=user-menu]" /></label>
          </>
        ) : (
          <>
            <label>Login URL (path or full URL)<input required className={input} value={form.loginUrl} onChange={set('loginUrl')} /></label>
            <label>Username field selector<input required className={input} value={form.usernameSelector} onChange={set('usernameSelector')} /></label>
            <label>Password field selector<input required className={input} value={form.passwordSelector} onChange={set('passwordSelector')} /></label>
            <label>Submit button selector (blank = Enter)<input className={input} value={form.submitSelector} onChange={set('submitSelector')} /></label>
            <label>Success selector (optional)<input className={input} value={form.successSelector} onChange={set('successSelector')} /></label>
            <label>Username<input required className={input} value={form.username} onChange={set('username')} /></label>
            <label>Password {editingExisting && <span className="text-slate-500">(leave blank to keep)</span>}
              <input type="password" autoComplete="new-password" required={!editingExisting} className={input} value={form.password} onChange={set('password')} />
            </label>
          </>
        )}
        <div className="col-span-2 flex gap-2">
          <button className="rounded bg-blue-600 px-3 py-1.5 text-white hover:bg-blue-700">{editingExisting ? 'Update profile' : 'Add profile'}</button>
          {(editingExisting || names.length > 0) && <button type="button" onClick={close} className="rounded border border-slate-300 px-3 py-1.5 dark:border-slate-700">Cancel</button>}
        </div>
      </form>}
    </section>
  );
}
