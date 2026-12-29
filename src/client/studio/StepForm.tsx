import type { ReactNode } from 'react';
import { CHECK_TONE, describeCheck, type SelectorCheck } from '../components/SelectorPicker';
import { thumbUrl } from '../lib/api';
import { plural } from '../lib/format';
import { Button, Check, fieldClass, Input, Notice, Select, Textarea } from '../ui';
import { supportsOptional, type Step } from '../../shared/steps';
import { splitKey, type ScenarioTable } from '../../shared/table';
import { catalogFor, FIELDS, summary, type RefHead } from './model';

export function FieldErrors({ messages }: { messages: string[] }) {
  if (messages.length === 0) return null;
  return <span className="block text-sm text-bad">{messages.join('; ')}</span>;
}

/** Live-page match counts for a selector field's values. */
function SelectorChecks({ values, checks }: { values: string[]; checks: Record<string, SelectorCheck> }) {
  const shown = values.map((x) => x.trim()).filter((x) => x && checks[x]);
  if (shown.length === 0) return null;
  return (
    <span className="block space-y-0.5 text-sm">
      {shown.map((sel) => {
        const d = describeCheck(checks[sel]);
        return <span key={sel} className={`block ${CHECK_TONE[d.tone]}`}>{d.tone === 'ok' ? '✓' : '⚠'} {values.length > 1 ? <code>{sel}</code> : null}{values.length > 1 ? ': ' : ''}{d.text}</span>;
      })}
    </span>
  );
}

const MAX_THUMBS = 6;

/** Current references for a checkpoint key, and a warning when renaming a key that has references. */
function CheckpointReferences({ stepKey, savedKey, heads, table }: { stepKey: string; savedKey?: string; heads: RefHead[]; table: ScenarioTable | null }) {
  // With a table, every row has a reference of its own.
  const of = (key: string) => heads.filter((h) => splitKey(h.key, table).key === key && h.current_sha256);
  const mine = of(stepKey);
  const renamedFrom = savedKey && savedKey !== stepKey ? of(savedKey) : [];
  return (
    <section className="space-y-2">
      <h3 className="text-sm text-muted">Current reference</h3>
      {renamedFrom.length > 0 && (
        <Notice tone="info">
          Renamed from <code>{savedKey}</code>, which has references ({table ? renamedFrom.length : renamedFrom.map((h) => `${h.viewport} r${h.current_revision}`).join(', ')}).
          They move to the new key when you save.
        </Notice>
      )}
      {mine.length > 0 ? (
        <div className="flex flex-wrap gap-3">
          {mine.slice(0, MAX_THUMBS).map((h) => (
            <a key={h.id} href={`/api/artifacts/${h.current_sha256}`} target="_blank" rel="noreferrer" title="Open the full image" className="block">
              <img src={thumbUrl(h.current_sha256, 192)!} alt={`${h.key} ${h.viewport} reference`} loading="lazy" className="max-h-28 w-auto rounded border border-line" />
              <span className="block text-sm text-muted">{table && `${splitKey(h.key, table).row} · `}{h.viewport} · r{h.current_revision}</span>
            </a>
          ))}
          {mine.length > MAX_THUMBS && <span className="self-center text-sm text-muted">and {mine.length - MAX_THUMBS} more</span>}
        </div>
      ) : (
        <p className="text-sm text-muted">None yet for <code>{stepKey}</code>. The first run's capture goes to review.</p>
      )}
    </section>
  );
}

/** A label tied to its control by id, so that a button can sit next to it. */
function Labelled({ id, label, action, children }: { id: string; label: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex min-h-5 items-center justify-between gap-2"><label htmlFor={id} className="text-sm text-muted">{label}</label>{action}</div>
      {children}
    </div>
  );
}

/** The settings of one step. */
export function StepForm({ step, index, profiles, problems, onChange, live, checks, onCheck, onPick, refHeads, savedKey, onDebugTo, groups, onUnlink, table }: {
  step: Step; index: number; profiles: string[]; problems?: Record<string, string[]>; onChange: (key: string, value: unknown) => void;
  /** Whether a live page session is open (selectors are checked against it). */
  live: boolean;
  checks: Record<string, SelectorCheck>;
  onCheck: (selectors: string[]) => void;
  /** Left out where picking on the live page is not possible. */
  onPick?: (key: string, list: boolean) => void;
  refHeads: RefHead[];
  /** The step's checkpoint key as last saved (capture steps). */
  savedKey?: string;
  onDebugTo?: () => void;
  groups: Record<string, Step[]>;
  onUnlink: () => void;
  table: ScenarioTable | null;
}) {
  const fields = FIELDS[step.type] ?? [];
  const get = (k: string) => (step as unknown as Record<string, unknown>)[k];
  const known = new Set([...fields.map((f) => f.key), 'note']);
  // Problems on fields the form does not show (and on the step itself) are listed at the top.
  const unplaced = Object.entries(problems ?? {}).filter(([k]) => !known.has(k)).map(([k, m]) => `${k || 'step'}: ${m.join(', ')}`);
  const noteErrs = problems?.note ?? [];
  return (
    <div className="space-y-4">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <h2 className="font-semibold">{index + 1}. {catalogFor(step.type).label}</h2>
        {onDebugTo && <Button size="sm" variant="link" onClick={onDebugTo}
          title={index === 0 ? 'Open the debugger on this step' : `Open the page, run steps 1–${index} automatically, and stop at this step`}>{index === 0 ? 'Debug this step' : 'Debug up to here'}</Button>}
      </div>
      <FieldErrors messages={unplaced} />
      {fields.map((f) => {
        const v = get(f.key);
        const errs = problems?.[f.key] ?? [];
        const id = `step-${f.key}`;
        const shared = { id, invalid: errs.length > 0, className: 'mono w-full' };
        const notes = (
          <>
            <FieldErrors messages={errs} />
            {f.selector && live && <SelectorChecks values={Array.isArray(v) ? (v as string[]) : typeof v === 'string' ? [v] : []} checks={checks} />}
            {f.hint && f.kind !== 'bool' && <span className="text-sm text-muted">{f.hint}</span>}
          </>
        );
        if (f.kind === 'bool') return <div key={f.key}><Check checked={!!v} onChange={(e) => onChange(f.key, e.target.checked)} label={f.label} hint={f.hint} />{notes}</div>;
        return (
          <Labelled key={f.key} id={id} label={f.label} action={f.selector && onPick && (
            <Button size="sm" variant="ghost" icon="target" onClick={() => onPick(f.key, f.kind === 'list')} className="text-link"
              title={f.kind === 'list' ? 'Pick an element on the live page and add its selector' : 'Pick an element on the live page'}>{f.kind === 'list' ? 'Pick and add' : 'Pick'}</Button>
          )}>
            {f.kind === 'text' && <Input {...shared} placeholder={f.placeholder} value={(v as string) ?? ''}
              onBlur={f.selector && live ? (e) => onCheck([e.target.value]) : undefined}
              onChange={(e) => onChange(f.key, e.target.value === '' && f.optional ? undefined : e.target.value)} />}
            {f.kind === 'number' && <Input {...shared} type="number" placeholder={f.placeholder} value={v === undefined || v === null ? '' : String(v)}
              // Empty means "use the default", rather than storing 0.
              onChange={(e) => onChange(f.key, e.target.value === '' ? undefined : Number(e.target.value))} />}
            {f.kind === 'textarea' && <Textarea {...shared} rows={step.type === 'customJs' ? 12 : 4} placeholder={f.placeholder} value={(v as string) ?? ''} onChange={(e) => onChange(f.key, e.target.value)} />}
            {f.kind === 'list' && <Textarea {...shared} rows={3} value={((v as string[]) ?? []).join('\n')}
              onBlur={f.selector && live ? () => onCheck((v as string[]) ?? []) : undefined}
              onChange={(e) => onChange(f.key, e.target.value.split('\n').map((x) => x.trim()).filter(Boolean))} />}
            {f.kind === 'choice' && (
              <Select {...shared} className="w-full" value={String(v ?? f.options?.[0]?.[0] ?? '')} onChange={(e) => onChange(f.key, e.target.value)}>
                {f.options?.map(([value, text]) => <option key={value} value={value}>{text}</option>)}
              </Select>
            )}
            {f.kind === 'group' && (
              <Select {...shared} className="w-full" value={String(v ?? '')} onChange={(e) => onChange(f.key, e.target.value)}>
                {!groups[String(v)] && <option value={String(v ?? '')}>{v ? `${String(v)} (missing)` : 'Choose a group…'}</option>}
                {Object.keys(groups).map((g) => <option key={g} value={g}>{g}</option>)}
              </Select>
            )}
            {f.kind === 'profile' && (
              <>
                <Select {...shared} className="w-full" value={(v as string) ?? ''} onChange={(e) => onChange(f.key, e.target.value)}>
                  {!profiles.includes(String(v)) && <option value={String(v ?? '')}>{String(v ?? '')}</option>}
                  {profiles.map((p) => <option key={p} value={p}>{p}</option>)}
                </Select>
                {profiles.length === 0 && <span className="text-sm text-warn">No sign-in profiles yet. Add one in the project, under Sign-in & secrets.</span>}
              </>
            )}
            {notes}
          </Labelled>
        );
      })}
      {step.type === 'capture' && <CheckpointReferences stepKey={step.key} savedKey={savedKey} heads={refHeads} table={table} />}
      {step.type === 'useGroup' && groups[step.group] && (
        <section className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm text-muted">{plural(groups[step.group].length, 'step')} in “{step.group}”</h3>
            <Button size="sm" variant="link" onClick={onUnlink} title="Replace this link with copies of the steps, which you can then edit here">Unlink (insert copies)</Button>
          </div>
          <ol className="list-decimal space-y-0.5 pl-5">
            {groups[step.group].map((g, k) => <li key={k} className={g.disabled ? 'truncate line-through opacity-60' : 'truncate'}>{summary(g)}</li>)}
          </ol>
          <p className="text-sm text-muted">To change the group, edit copies of its steps and save them as a group with the same name.</p>
        </section>
      )}
      <Labelled id="step-note" label="Note (optional)">
        <input id="step-note" className={`${fieldClass(noteErrs.length > 0)} h-8 px-2`} placeholder="Why this step is here" maxLength={200} value={step.note ?? ''}
          onChange={(e) => onChange('note', e.target.value === '' ? undefined : e.target.value)} />
        <FieldErrors messages={noteErrs} />
      </Labelled>
      <div className="space-y-3 border-t border-line pt-4">
        {supportsOptional(step.type) && <Check checked={!!get('optional')} onChange={(e) => onChange('optional', e.target.checked || undefined)} label="Optional step"
          hint="If it fails, for example a cookie banner that is not always shown, the run logs it and continues." />}
        <Check checked={!!step.disabled} onChange={(e) => onChange('disabled', e.target.checked || undefined)} label="Disabled" hint="Kept in the scenario but skipped when it runs (Ctrl+/)." />
      </div>
    </div>
  );
}
