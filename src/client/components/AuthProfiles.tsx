import { useState, type FormEvent } from 'react';
import { confirmDialog } from './Dialogs';
import { api, ApiError } from '../lib/api';
import { plural } from '../lib/format';
import type { FailureAdvice } from '../../shared/advice';
import { Button, Cell, Dialog, Field, Input, Notice, Row, Segmented, Select, Table, Textarea } from '../ui';

export interface AuthProfileView {
  kind?: 'form' | 'cookies';
  loginUrl: string; usernameSelector: string; passwordSelector: string;
  submitSelector?: string; successSelector?: string; signedOutSelector?: string; username: string; passwordSet: boolean;
  cookieUrl?: string; cookieNames?: string[];
}

type Kind = 'form' | 'cookies';
const EMPTY = { kind: 'form' as Kind, name: '', loginUrl: '/login', usernameSelector: '', passwordSelector: '', submitSelector: '', successSelector: '', signedOutSelector: '', username: '', password: '', curl: '' };

/**
 * Reusable sign-in profiles. Passwords are encrypted on the server and never returned; scripts refer
 * to a profile by name (`authenticate` step) and the server supplies the credentials at run time.
 */
export function AuthProfiles({ projectId, environments, profiles, onChanged, onError }: {
  projectId: string; environments: string[]; profiles: Record<string, AuthProfileView>; onChanged: () => void; onError: (m: string) => void;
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
      submitSelector: p.submitSelector ?? '', successSelector: p.successSelector ?? '', signedOutSelector: p.signedOutSelector ?? '', username: p.username, password: '' });
    setSaved(null);
    setEditingExisting(true);
    setOpen(true);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const { name, password, curl, ...rest } = form;
    const body: Record<string, unknown> = rest.kind === 'cookies'
      ? { kind: 'cookies', loginUrl: rest.loginUrl || '/', successSelector: rest.successSelector || undefined, signedOutSelector: rest.signedOutSelector || undefined }
      : { ...rest, submitSelector: rest.submitSelector || undefined, successSelector: rest.successSelector || undefined, signedOutSelector: rest.signedOutSelector || undefined };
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

  const [env, setEnv] = useState(environments[0] ?? '');
  const [checking, setChecking] = useState<string | null>(null);
  const [checked, setChecked] = useState<{ name: string; ok: boolean; url?: string; image?: string | null; message?: string; advice?: FailureAdvice | null } | null>(null);
  const check = async (name: string) => {
    setChecking(name); setChecked(null);
    try {
      setChecked({ name, ...(await api<{ ok: boolean }>(`/api/projects/${projectId}/auth-profiles/${encodeURIComponent(name)}/check`, { body: { environment: environments.includes(env) ? env : environments[0] } })) });
    } catch (err) { onError((err as Error).message); } finally { setChecking(null); }
  };

  const remove = async (name: string) => {
    if (!(await confirmDialog({ title: `Delete sign-in profile "${name}"?`, message: 'Scenarios that use it will fail until it is recreated.', confirmLabel: 'Delete profile', danger: true }))) return;
    await api(`/api/projects/${projectId}/auth-profiles/${encodeURIComponent(name)}`, { method: 'DELETE' }).catch((e) => onError((e as Error).message));
    onChanged();
  };

  const names = Object.keys(profiles);
  const set = (k: keyof typeof EMPTY) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  const isSession = form.kind === 'cookies';
  const setKind = (k: Kind) => setForm({ ...form, kind: k, loginUrl: k === 'cookies' ? (form.loginUrl === '/login' ? '/' : form.loginUrl) : (form.loginUrl === '/' ? '/login' : form.loginUrl) });

  return (
    <section aria-label="Sign-in profiles" className="space-y-3">
      <div><h2 className="text-lg font-semibold">Sign-in profiles</h2>
        <p className="mt-1 text-sm text-muted">Scenarios use these with the <i>Sign in with profile</i> step. Fill in a login form, or paste a cURL command from a signed-in browser to reuse its session. Passwords and cookies are encrypted and never shown again.</p></div>
      {names.length > 0 && (
        <Table head={['Name', 'Kind', 'Address', 'User', <span key="a" className="sr-only">Actions</span>]}>
          {names.map((n) => {
            const p = profiles[n];
            const session = p.kind === 'cookies';
            return (
              <Row key={n}>
                <Cell className="font-medium">{n}</Cell>
                <Cell label="Kind">{session ? 'session cookies' : 'login form'}</Cell>
                <Cell label="Address" className="break-all">{session ? p.cookieUrl : p.loginUrl}</Cell>
                <Cell label="User">{session ? plural(p.cookieNames?.length ?? 0, 'cookie') : p.username}</Cell>
                <Cell className="md:w-px"><span className="-ml-2 flex md:-my-1 md:ml-0">
                  <Button size="sm" variant="ghost" disabled={!!checking || !environments.length} onClick={() => check(n)}>{checking === n ? 'Signing in…' : 'Check sign-in'}</Button>
                  <Button size="sm" variant="ghost" onClick={() => edit(n)}>Edit</Button>
                  <Button size="sm" variant="danger-quiet" onClick={() => remove(n)}>Delete</Button>
                </span></Cell>
              </Row>
            );
          })}
        </Table>
      )}
      {names.length > 0 && environments.length > 1 && <Field label="Check sign-in on"><Select value={env} onChange={(e) => setEnv(e.target.value)}>{environments.map((n) => <option key={n}>{n}</option>)}</Select></Field>}
      {checked && (
        <Dialog size="lg" title={checked.ok ? `“${checked.name}” signs in` : `“${checked.name}” does not sign in`} onClose={() => setChecked(null)} footer={<Button onClick={() => setChecked(null)}>Close</Button>}>
          <div className="space-y-3">
            {!checked.ok && <Notice tone="bad"><span className="break-words">{checked.message}</span>{checked.advice && <span className="block">{checked.advice.text}</span>}</Notice>}
            {checked.ok && !profiles[checked.name]?.successSelector && !profiles[checked.name]?.signedOutSelector && profiles[checked.name]?.kind === 'cookies'
              && <Notice tone="warn">Look at the picture to be sure: this profile has no selector that tells whether it is signed in. Add a success selector, so that runs notice when the cookies expire.</Notice>}
            {checked.image && <figure><img src={`data:image/jpeg;base64,${checked.image}`} alt={`The page after signing in with ${checked.name}`} className="w-full rounded border border-line" /><figcaption className="break-all text-sm text-muted">{checked.url}</figcaption></figure>}
          </div>
        </Dialog>
      )}
      {saved && <Notice tone="ok" onDismiss={() => setSaved(null)}>{saved}</Notice>}
      {!open && names.length > 0 && <Button icon="plus" onClick={() => { setSaved(null); setOpen(true); }}>Add profile</Button>}
      {(open || names.length === 0) && (
        <form onSubmit={submit} className="space-y-4 rounded-lg bg-surface p-4">
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="font-medium">{editingExisting ? `Edit "${form.name}"` : 'New profile'}</h3>
            <Segmented label="Profile type" value={form.kind} onChange={setKind}
              options={[{ id: 'form', label: 'Login form', disabled: editingExisting && isSession }, { id: 'cookies', label: 'Paste cURL', disabled: editingExisting && !isSession }]} />
          </div>
          <div className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
            <Field label="Profile name"><Input required disabled={editingExisting} value={form.name} onChange={set('name')} /></Field>
            {isSession ? (
              <>
                <Field label="Check address (used with the success selector)"><Input value={form.loginUrl} onChange={set('loginUrl')} placeholder="/" /></Field>
                <Field className="sm:col-span-2" label={`cURL command${editingExisting ? ' (leave blank to keep the stored cookies)' : ''}`}
                  hint="In the browser's developer tools, open Network, right-click a request to your app, and choose Copy as cURL. Only the cookies are kept, for the host the request went to. Other headers, such as Authorization, are not replayed. Sessions expire: paste a fresh command when runs start failing.">
                  <Textarea required={!editingExisting} rows={4} spellCheck={false} className="mono" value={form.curl} onChange={set('curl')} placeholder={"curl 'https://app.example.com/dashboard' -H 'cookie: session=…'"} />
                </Field>
                <Field label="Success selector (recommended)" hint="Something only a signed-in user sees. Without it, nobody notices that the cookies have expired."><Input value={form.successSelector} onChange={set('successSelector')} placeholder="[data-testid=user-menu]" className="mono" /></Field>
                <Field label="Signed out when this is visible (optional)" hint="Such as the login form. Checked before every capture, so an expired session fails instead of being captured."><Input value={form.signedOutSelector} onChange={set('signedOutSelector')} placeholder="form.login" className="mono" /></Field>
              </>
            ) : (
              <>
                <Field label="Login address (path or full URL)"><Input required value={form.loginUrl} onChange={set('loginUrl')} /></Field>
                <Field label="Username"><Input required value={form.username} onChange={set('username')} autoComplete="off" /></Field>
                <Field label={`Password${editingExisting ? ' (leave blank to keep)' : ''}`}><Input type="password" autoComplete="new-password" required={!editingExisting} value={form.password} onChange={set('password')} /></Field>
                <Field label="Username field selector"><Input required className="mono" value={form.usernameSelector} onChange={set('usernameSelector')} placeholder="input[name=email]" /></Field>
                <Field label="Password field selector"><Input required className="mono" value={form.passwordSelector} onChange={set('passwordSelector')} placeholder="input[type=password]" /></Field>
                <Field label="Submit button selector (blank = Enter)"><Input className="mono" value={form.submitSelector} onChange={set('submitSelector')} /></Field>
                <Field label="Success selector (optional)"><Input className="mono" value={form.successSelector} onChange={set('successSelector')} /></Field>
                <Field label="Signed out when this is visible (optional)" hint="Checked before every capture. Blank: when both the username and the password field are visible."><Input className="mono" value={form.signedOutSelector} onChange={set('signedOutSelector')} /></Field>
              </>
            )}
          </div>
          <div className="flex gap-2">
            <Button variant="primary">{editingExisting ? 'Update profile' : 'Add profile'}</Button>
            {(editingExisting || names.length > 0) && <Button onClick={close} type="button">Cancel</Button>}
          </div>
        </form>
      )}
    </section>
  );
}
