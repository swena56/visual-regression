import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import type { ScenarioRef } from '../studio/model';
import { Button, Dialog, Field, Notice, Select } from '../ui';

/** Chooses the step group that runs before a scenario. `groups` are the ones without captures. */
export function StartWithDialog({ scenario, groups, onSaved, onClose }: { scenario: ScenarioRef; groups: string[]; onSaved: () => void; onClose: () => void }) {
  const [group, setGroup] = useState(scenario.start_group ?? '');
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await api(`/api/scenarios/${scenario.id}`, { method: 'PATCH', body: { startGroup: group || null } });
      onSaved();
    } catch (err) { setError((err as Error).message); }
  };
  return (
    <Dialog title={`Start "${scenario.name}" with`} description="The steps of this group run first, in the same page: to close a banner, choose a region or open a certain view. Later changes to the group apply to the next run." onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" type="submit" form="start-with">Save</Button></>}>
      <form id="start-with" onSubmit={submit} className="space-y-4">
        <Field label="Step group"><Select autoFocus value={group} onChange={(e) => setGroup(e.target.value)}>
          <option value="">nothing</option>{groups.map((g) => <option key={g}>{g}</option>)}
        </Select></Field>
        {groups.length === 0 && <Notice tone="info">There is no group to choose yet. Open a scenario with the steps you need, then save them under Groups → Save steps as a group. Groups that take captures cannot be used here.</Notice>}
        {error && <Notice tone="bad">{error}</Notice>}
      </form>
    </Dialog>
  );
}
