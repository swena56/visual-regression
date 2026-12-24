import { useEffect, useState, type ReactNode } from 'react';
import { confirmDialog } from '../components/Dialogs';
import { api, ApiError } from '../lib/api';
import { plural } from '../lib/format';
import { Button, Check, Field, IconButton, Input } from '../ui';
import type { ProjectDetail, Settings } from './types';

function Part({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="grid gap-x-8 gap-y-3 border-b border-line py-6 first:pt-2 xl:grid-cols-[15rem_minmax(0,1fr)]">
      <div><h2 className="font-semibold">{title}</h2>{hint && <p className="mt-1 text-sm text-muted">{hint}</p>}</div>
      <div className="min-w-0 space-y-3">{children}</div>
    </section>
  );
}

/** Environments, what makes runs repeatable, branches, retention and step groups. The rest is set through the API. */
export function ProjectSettings({ project, onSaved, onError }: { project: ProjectDetail; onSaved: () => void; onError: (m: string | null) => void }) {
  const [saved, setSaved] = useState(false);
  const [envs, setEnvs] = useState<{ name: string; baseUrl: string }[]>([]);
  const [retention, setRetention] = useState<string>('');
  /** Frozen time as a datetime-local value, read as UTC. Blank means the real clock. */
  const [frozen, setFrozen] = useState('');
  const [seed, setSeed] = useState('');
  const [mismatch, setMismatch] = useState('0');
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [carryOver, setCarryOver] = useState(false);
  const [busy, setBusy] = useState(false);

  const { environments: e0, retentionDays, frozenTime: f0, randomSeed, comparison, defaultBranch: b0, carryOverApprovals } = project.settings;
  const stored = JSON.stringify([e0, retentionDays, f0, randomSeed, comparison.maxMismatchPct, b0, carryOverApprovals]);
  useEffect(() => {
    setEnvs(Object.entries(project.settings.environments).map(([name, e]) => ({ name, baseUrl: e.baseUrl })));
    setRetention(project.settings.retentionDays ? String(project.settings.retentionDays) : '');
    setFrozen(project.settings.frozenTime ? new Date(project.settings.frozenTime).toISOString().slice(0, 16) : '');
    setSeed(project.settings.randomSeed === undefined ? '' : String(project.settings.randomSeed));
    setMismatch(String(project.settings.comparison.maxMismatchPct));
    setDefaultBranch(project.settings.defaultBranch);
    setCarryOver(project.settings.carryOverApprovals);
    // Compared by content: loading the project again, for example after saving a secret, must not undo what is being typed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, stored]);

  const save = async () => {
    setBusy(true);
    setSaved(false);
    onError(null);
    try {
      const environments: Record<string, { baseUrl: string }> = {};
      for (const e of envs) {
        if (!e.name.trim()) continue;
        if (environments[e.name.trim()]) throw new Error(`environment "${e.name}" appears twice`);
        environments[e.name.trim()] = { baseUrl: e.baseUrl.trim() };
      }
      const days = retention.trim() === '' ? undefined : Number(retention);
      if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new Error('retention must be a whole number of days, 1 to 3650');
      const seedValue = seed.trim() === '' ? undefined : Number(seed);
      if (seedValue !== undefined && !Number.isSafeInteger(seedValue)) throw new Error('random seed must be a whole number, or blank for real randomness');
      const allowance = Number(mismatch);
      if (mismatch.trim() === '' || !(allowance >= 0 && allowance <= 100)) throw new Error('allowed difference must be a percentage from 0 to 100');
      const storedTime = project.settings.frozenTime;
      // The field holds minutes only: keep the stored value, seconds included, unless it was changed.
      const frozenTime = !frozen ? undefined : storedTime && new Date(storedTime).toISOString().slice(0, 16) === frozen ? storedTime : `${frozen}:00.000Z`;
      // Sign-in profiles and step groups are managed by their own routes; the server keeps the stored ones.
      const { stepGroups: _g, retentionDays: _r, authProfiles: _a, frozenTime: _f, randomSeed: _s, ...rest } = project.settings as Settings & { authProfiles?: unknown };
      await api(`/api/projects/${project.id}/settings`, {
        method: 'PUT',
        body: {
          ...rest, environments, comparison: { ...rest.comparison, maxMismatchPct: allowance },
          defaultBranch: defaultBranch.trim() || 'main', carryOverApprovals: carryOver,
          ...(frozenTime ? { frozenTime } : {}), ...(seedValue !== undefined ? { randomSeed: seedValue } : {}),
          ...(days !== undefined ? { retentionDays: days } : {}),
        },
      });
      onSaved();
      setSaved(true);
    } catch (err) {
      onError(err instanceof ApiError ? (err.body?.message ?? err.message) : (err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const deleteGroup = async (name: string) => {
    if (!(await confirmDialog({ title: `Delete the step group "${name}"?`, message: 'Scenarios that already use its steps keep their copies.', confirmLabel: 'Delete group', danger: true }))) return;
    try { await api(`/api/projects/${project.id}/step-groups/${encodeURIComponent(name)}`, { method: 'DELETE' }); onSaved(); } catch (err) { onError(String(err)); }
  };

  const groups = Object.entries(project.settings.stepGroups ?? {});
  const { timezone, locale, stability } = project.settings;
  return (
    <div className="max-w-4xl">
      <Part title="Environments" hint="Where the site runs. Each run uses one of them.">
        {envs.map((e, i) => (
          <div key={i} className="flex gap-2">
            <Input aria-label="Environment name" value={e.name} onChange={(ev) => setEnvs(envs.map((x, j) => (j === i ? { ...x, name: ev.target.value } : x)))} placeholder="staging" className="w-28 shrink-0 sm:w-36" />
            <Input aria-label="Address" value={e.baseUrl} onChange={(ev) => setEnvs(envs.map((x, j) => (j === i ? { ...x, baseUrl: ev.target.value } : x)))} placeholder="https://staging.example.com" className="flex-1" />
            <IconButton icon="trash" label={`Remove ${e.name || 'environment'}`} onClick={() => setEnvs(envs.filter((_, j) => j !== i))} />
          </div>
        ))}
        <Button size="sm" icon="plus" onClick={() => setEnvs([...envs, { name: '', baseUrl: '' }])}>Add environment</Button>
      </Part>
      <Part title="Repeatable runs" hint="Fixed values make a page look the same on every run. Leave one blank to use the real clock or real randomness.">
        <div className="flex flex-wrap gap-4">
          <Field label="Fixed date and time (UTC)"><Input type="datetime-local" name="frozenTime" value={frozen} onChange={(e) => setFrozen(e.target.value)} /></Field>
          <Field label="Random seed"><Input name="randomSeed" value={seed} onChange={(e) => setSeed(e.target.value)} inputMode="numeric" placeholder="off" className="w-28" /></Field>
          <Field label="Allowed difference (%)"><Input name="maxMismatchPct" value={mismatch} onChange={(e) => setMismatch(e.target.value)} inputMode="decimal" className="w-28" /></Field>
        </div>
        <p className="text-sm text-muted">Changing the date or seed can change how pages look, so existing references may need approving again.</p>
        <p className="text-sm text-muted">Time zone {timezone}, locale {locale}. A capture is stable when {stability.frames} frames agree, within {plural(stability.maxAttempts, 'attempt')}. These are set through the API.</p>
      </Part>
      <Part title="Git branches" hint="Runs of other branches keep their own references, so approving a change there does not affect anyone else.">
        <Field label="Default branch" className="w-52"><Input name="defaultBranch" value={defaultBranch} onChange={(e) => setDefaultBranch(e.target.value)} className="mono" /></Field>
        <Check name="carryOverApprovals" checked={carryOver} onChange={(e) => setCarryOver(e.target.checked)} label="Carry approvals over after a merge"
          hint="When the default branch shows exactly the image someone approved on a branch in the last 90 days, accept it without asking again. When off, each change is approved once more after the merge." />
      </Part>
      <Part title="Clean-up" hint="Finished runs older than this are deleted. References are kept.">
        <Field label="Keep finished runs for (days)" className="w-52"><Input value={retention} onChange={(e) => setRetention(e.target.value)} inputMode="numeric" placeholder="keep everything" /></Field>
      </Part>
      <div className="sticky bottom-0 flex items-center gap-3 border-b border-line bg-canvas py-3">
        <Button variant="primary" disabled={busy} onClick={save}>Save settings</Button>
        {saved && <span role="status" className="text-sm text-ok">Saved</span>}
      </div>
      <Part title="Step groups" hint="Steps shared by several scenarios. Changes here apply at once.">
        {groups.length === 0 && <p className="text-sm text-muted">None yet. Save steps as a group in a scenario.</p>}
        <ul>
          {groups.map(([name, steps]) => (
            <li key={name} className="flex items-center gap-2"><span className="flex-1">{name} <span className="text-sm text-muted">{plural(steps.length, 'step')}</span></span>
              <IconButton icon="trash" label={`Delete ${name}`} onClick={() => void deleteGroup(name)} /></li>
          ))}
        </ul>
      </Part>
    </div>
  );
}
