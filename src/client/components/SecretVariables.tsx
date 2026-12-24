import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { Button, Field, Input } from '../ui';
import { confirmDialog } from './Dialogs';

/** Variables whose values are encrypted on the server and never shown again. Scripts read them from `env` like any other. */
export function SecretVariables({ projectId, names, onChanged, onError }: {
  projectId: string; names: string[]; onChanged: () => void; onError: (m: string | null) => void;
}) {
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const url = (n: string) => `/api/projects/${projectId}/secrets/${encodeURIComponent(n)}`;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    onError(null);
    try {
      await api(url(name.trim()), { method: 'PUT', body: { value } });
      setName('');
      setValue('');
      onChanged();
    } catch (err) { onError((err as Error).message); }
  };
  const remove = async (n: string) => {
    if (!(await confirmDialog({ title: `Delete the secret variable "${n}"?`, message: 'Scripts that use it get no value until it is set again.', confirmLabel: 'Delete variable', danger: true }))) return;
    try { await api(url(n), { method: 'DELETE' }); onChanged(); } catch (err) { onError((err as Error).message); }
  };

  return (
    <section aria-label="Secret variables" className="space-y-3">
      <div><h2 className="text-lg font-semibold">Secret variables</h2>
        <p className="mt-1 text-sm text-muted">For keys and tokens a script needs. Scripts read them as <code>env.NAME</code>. Values are encrypted, hidden in logs, and cannot be viewed after saving.</p></div>
      {names.length > 0 && (
        <ul className="divide-y divide-line border-y border-line">
          {names.map((n) => (
            <li key={n} className="flex items-center gap-1 py-1">
              <code className="mono min-w-0 flex-1 truncate text-sm">{n}</code>
              <Button size="sm" variant="ghost" onClick={() => { setName(n); setValue(''); }}>Replace<span className="sr-only"> {n}</span></Button>
              <Button size="sm" variant="danger-quiet" onClick={() => remove(n)}>Delete<span className="sr-only"> {n}</span></Button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={save} className="flex flex-wrap items-end gap-3">
        <Field label="Name"><Input required name="secretName" value={name} onChange={(e) => setName(e.target.value)} placeholder="API_TOKEN" autoComplete="off" pattern="[A-Za-z_][A-Za-z0-9_]*"
          title="Letters, digits and underscores, not starting with a digit" className="mono w-52" /></Field>
        <Field label="Value"><Input required name="secretValue" type="password" value={value} onChange={(e) => setValue(e.target.value)} autoComplete="new-password" className="w-64" /></Field>
        <Button>{names.includes(name.trim()) ? 'Replace value' : 'Save variable'}</Button>
      </form>
    </section>
  );
}
