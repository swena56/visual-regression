import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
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

  const input = 'mt-1 block rounded border border-slate-300 bg-transparent px-2 py-1 dark:border-slate-700';
  return (
    <section aria-label="Secret variables" className="rounded-lg border border-slate-200 p-3 dark:border-slate-800">
      <h2 className="font-semibold">Secret variables</h2>
      <p className="mt-1 text-xs text-muted">For keys and tokens a script needs. Scripts read them as <code>env.NAME</code>. Values are encrypted, hidden in logs, and cannot be viewed after saving.</p>
      <ul className="my-2 space-y-1 text-sm">
        {names.map((n) => (
          <li key={n} className="flex items-center gap-3">
            <code className="mono text-xs">{n}</code>
            <button onClick={() => { setName(n); setValue(''); }} className="text-xs text-link hover:underline">Replace<span className="sr-only"> {n}</span></button>
            <button onClick={() => remove(n)} className="text-xs text-red-600 hover:underline">Delete<span className="sr-only"> {n}</span></button>
          </li>
        ))}
      </ul>
      <form onSubmit={save} className="flex flex-wrap items-end gap-2 text-xs">
        <label>Name
          <input required name="secretName" value={name} onChange={(e) => setName(e.target.value)} placeholder="API_TOKEN" autoComplete="off" pattern="[A-Za-z_][A-Za-z0-9_]*"
            title="Letters, digits and underscores, not starting with a digit" className={`${input} mono w-48`} />
        </label>
        <label>Value
          <input required name="secretValue" type="password" value={value} onChange={(e) => setValue(e.target.value)} autoComplete="new-password" className={`${input} w-64`} />
        </label>
        <button className="rounded bg-blue-600 px-3 py-1.5 text-white">{names.includes(name.trim()) ? 'Replace value' : 'Save variable'}</button>
      </form>
    </section>
  );
}
