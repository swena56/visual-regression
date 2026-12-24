import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { Button, Dialog, Field, Input, Loading, Notice } from '../ui';
import type { Aside, CaptureRow } from './model';

interface Settings {
  limits: { maxMismatchPct: number | null; colorThreshold: number | null; reason: string; by: string } | null;
  aside: Aside | null;
  project: { maxMismatchPct: number; colorThreshold: number };
  maxAsideDays: number;
}
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const numberOrNull = (text: string) => (text.trim() === '' ? null : Number(text.replace(',', '.')));

/** How strictly one checkpoint is compared, and whether it counts for now. For all its screen sizes, from the next run on. */
export function CheckpointDialog({ c, onClose, onSaved }: { c: CaptureRow; onClose: () => void; onSaved: (message: string) => void }) {
  const [s, setS] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pct, setPct] = useState('');
  const [colour, setColour] = useState('');
  const [why, setWhy] = useState('');
  const [until, setUntil] = useState(day(14));
  const [reason, setReason] = useState('');
  useEffect(() => {
    api<Settings>(`/api/captures/${c.id}/checkpoint`).then((r) => {
      setS(r);
      setPct(r.limits?.maxMismatchPct?.toString() ?? '');
      setColour(r.limits?.colorThreshold?.toString() ?? '');
      setWhy(r.limits?.reason ?? '');
      setReason(r.aside?.reason ?? '');
      if (r.aside) setUntil(r.aside.until);
    }).catch((e: Error) => setError(e.message));
  }, [c.id]);

  const save = async (message: string, method: string, path: string, body?: unknown) => {
    setBusy(true);
    setError(null);
    try {
      await api(`/api/captures/${c.id}/${path}`, { method, ...(body ? { body } : {}) });
      onSaved(message);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  const saveLimits = (e: FormEvent) => {
    e.preventDefault();
    const body = { maxMismatchPct: numberOrNull(pct), colorThreshold: numberOrNull(colour), reason: why };
    if ([body.maxMismatchPct, body.colorThreshold].some((n) => n !== null && !Number.isFinite(n))) { setError('Enter a number, or leave the field empty.'); return; }
    void save(`"${c.key}" is compared with ${body.maxMismatchPct === null && body.colorThreshold === null ? 'the project’s limits' : 'its own limits'} from the next run on.`, 'PUT', 'limits', body);
  };
  const saveAside = (e: FormEvent) => {
    e.preventDefault();
    void save(`"${c.key}" is set aside until ${until}, from the next run on.`, 'PUT', 'aside', { until, reason });
  };

  return (
    <Dialog title={`Checkpoint "${c.key}"`} description="Applies to every screen size of this checkpoint, from the next run on." onClose={onClose} footer={<Button onClick={onClose}>Close</Button>}>
      {error && <Notice tone="bad" className="mb-3">{error}</Notice>}
      {!s ? !error && <Loading /> : (
        <div className="space-y-6">
          <form onSubmit={saveLimits} aria-label="Limits" className="space-y-3">
            <h3 className="font-semibold">Limits</h3>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Allowed difference (%)" hint={`Empty: the project’s ${s.project.maxMismatchPct}`}><Input name="maxMismatchPct" inputMode="decimal" value={pct} onChange={(e) => setPct(e.target.value)} /></Field>
              <Field label="Colour tolerance (0 to 1)" hint={`Empty: the project’s ${s.project.colorThreshold}`}><Input name="colorThreshold" inputMode="decimal" value={colour} onChange={(e) => setColour(e.target.value)} /></Field>
            </div>
            <Field label="Why it needs its own limits"><Input name="limitsReason" value={why} maxLength={300} onChange={(e) => setWhy(e.target.value)} placeholder="The chart is drawn slightly differently each time" /></Field>
            {s.limits && <p className="text-sm text-muted">Set by {s.limits.by}.</p>}
            <Button type="submit" disabled={busy}>Save limits</Button>
          </form>
          <form onSubmit={saveAside} aria-label="Set aside" className="space-y-3 border-t border-line pt-4">
            <h3 className="font-semibold">Set aside</h3>
            <p className="text-sm text-muted">It is still captured and listed, but does not make a run fail until the end of that day. For a page that is known to be unreliable and will be fixed.</p>
            {s.aside && <Notice tone="warn">Set aside until {s.aside.until} by {s.aside.by}.</Notice>}
            <Field label="Until"><Input type="date" name="until" required min={day(0)} max={day(s.maxAsideDays)} value={until} onChange={(e) => setUntil(e.target.value)} /></Field>
            <Field label="Reason"><Input name="asideReason" required maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Waiting for the new carousel" /></Field>
            <div className="flex gap-2">
              <Button type="submit" disabled={busy}>{s.aside ? 'Change' : 'Set aside'}</Button>
              {s.aside && <Button variant="ghost" disabled={busy} onClick={() => void save(`"${c.key}" counts again from the next run on.`, 'DELETE', 'aside')}>Count it again</Button>}
            </div>
          </form>
        </div>
      )}
    </Dialog>
  );
}
