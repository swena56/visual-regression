import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { Button, Check, Dialog, Field, Input, Notice } from '../ui';

export function NewScenarioDialog({ projectId, viewportNames, onAdded, onClose }: { projectId: string; viewportNames: string[]; onAdded: () => void; onClose: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [scriptPath, setScriptPath] = useState('');
  const [tags, setTags] = useState('');
  const [vps, setVps] = useState<string[]>(['desktop']);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    const path = scriptPath || `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'scenario'}.mjs`;
    try {
      await api(`/api/projects/${projectId}/scenarios`, {
        body: { name, scriptPath: path, tags: tags.split(',').map((t) => t.trim()).filter(Boolean), viewports: vps, createTemplate: true },
      });
      onAdded();
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <Dialog title="New scenario" description="A scenario opens a page, can click, type or sign in, and takes screenshots. You add its steps next." onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="new-scenario" disabled={!vps.length}>Create scenario</Button></>}>
      <form id="new-scenario" onSubmit={submit} className="space-y-4">
        <Field label="Name"><Input required autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Checkout" /></Field>
        <fieldset><legend className="mb-1 text-sm text-muted">Viewports</legend>
          <div className="flex flex-wrap gap-x-4">
            {viewportNames.map((v) => <Check key={v} checked={vps.includes(v)} onChange={(e) => setVps((cur) => (e.target.checked ? [...cur, v] : cur.filter((x) => x !== v)))} label={v} />)}
          </div>
        </fieldset>
        <Field label="Tags, separated by commas (optional)"><Input value={tags} onChange={(e) => setTags(e.target.value)} /></Field>
        <Field label="Script file (optional)" hint="Left blank, the name decides."><Input value={scriptPath} onChange={(e) => setScriptPath(e.target.value)} className="mono" /></Field>
        {error && <Notice tone="bad">{error}</Notice>}
      </form>
    </Dialog>
  );
}
