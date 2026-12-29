import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { CheckAddress } from '../components/CheckAddress';
import { Button, Check, Dialog, Field, Input, Notice, Textarea } from '../ui';

export function NewProjectDialog({ onCreated, onClose }: { onCreated: (id: string) => void | Promise<void>; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [envs, setEnvs] = useState('dev=http://localhost:3000');
  const [steady, setSteady] = useState(true);
  /** Environments whose certificate errors are ignored, by name and address: another address has to be accepted again. */
  const [trusted, setTrusted] = useState<string[]>([]);
  const parsed = envs.split('\n').map((l) => l.trim()).filter((l) => /^[^=:/]+=\s*https?:\/\/./i.test(l)).map((l) => ({ line: l, name: l.slice(0, l.indexOf('=')).trim(), address: l.slice(l.indexOf('=') + 1).trim() }));
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const lines = envs.split('\n').map((l) => l.trim()).filter(Boolean);
    const unnamed = lines.find((l) => !/^[^=:/]+=/.test(l));
    if (unnamed) { setError(`Give each environment a name, like dev=http://localhost:3000 (got "${unnamed}").`); return; }
    const environments = Object.fromEntries(lines.map((l) => {
      const [k, ...v] = l.split('=');
      return [k.trim(), { baseUrl: v.join('=').trim(), ...(trusted.includes(l) ? { ignoreCertificateErrors: true } : {}) }];
    }));
    try {
      const p = await api<{ id: string }>('/api/projects', {
        body: { name, settings: { environments, ...(steady ? { frozenTime: `${new Date().toISOString().slice(0, 10)}T12:00:00.000Z`, randomSeed: 42 } : {}) } },
      });
      await onCreated(p.id);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <Dialog title="New project" onClose={onClose} footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="new-project">Create</Button></>}>
      <form id="new-project" onSubmit={submit} className="space-y-4">
        <Field label="Name"><Input required autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Project name" /></Field>
        <Field label="Environments, one per line as name=address" hint="For example dev=http://localhost:3000. You can add more later.">
          <Textarea value={envs} onChange={(e) => setEnvs(e.target.value)} rows={3} spellCheck={false} className="mono" />
        </Field>
        {parsed.map((p) => (
          <div key={p.line} className="space-y-1">
            {parsed.length > 1 && <div className="text-sm text-muted">{p.name}</div>}
            <CheckAddress name={p.name} address={p.address} anyCertificate={trusted.includes(p.line)} onAnyCertificate={() => setTrusted((t) => [...t, p.line])} />
            {trusted.includes(p.line) && <Check checked onChange={() => setTrusted((t) => t.filter((x) => x !== p.line))} label={`Ignore certificate errors in ${p.name}`} />}
          </div>
        ))}
        <Check checked={steady} onChange={(e) => setSteady(e.target.checked)} label="Keep the clock and random values fixed"
          hint="Recommended. Pages that show the time or shuffle content otherwise differ on every run. You can change this later in the settings." />
        {error && <Notice tone="bad">{error}</Notice>}
      </form>
    </Dialog>
  );
}
