import { useCallback, useEffect, useState, type FormEvent, type PointerEvent as RPointerEvent } from 'react';
import { api } from '../lib/api';
import { Button, Field, Input } from '../ui';
import type { Box, CaptureRow, IgnoredArea } from './model';

/**
 * Choosing parts of a screenshot that later runs do not compare. Drawn on the image (AreaLayer) or typed as numbers, which
 * is also how it works without a mouse.
 */
export function IgnoreAreas({ c, draft, onDraft, areas, onAreas, onClose, onError }: {
  c: CaptureRow; draft: Box | null; onDraft: (b: Box | null) => void;
  areas: IgnoredArea[]; onAreas: (a: IgnoredArea[]) => void; onClose: () => void; onError: (m: string | null) => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [nextChange, setNextChange] = useState(0);
  const load = useCallback(() => api<IgnoredArea[]>(`/api/captures/${c.id}/ignored-areas`).then(onAreas).catch((e: Error) => onError(e.message)), [c.id, onAreas, onError]);
  useEffect(() => { void load(); }, [load]);

  const box = draft ?? { x: 0, y: 0, width: 0, height: 0 };
  const number = (label: string, key: keyof Box, max: number) => (
    <Field label={label}><Input type="number" min={key === 'x' || key === 'y' ? 0 : 1} max={max} required value={draft ? box[key] : ''} className="w-20"
      onChange={(e) => onDraft({ ...box, [key]: Math.max(0, Math.round(Number(e.target.value) || 0)) })} /></Field>
  );
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    onError(null);
    try { await work(); } catch (e) { onError((e as Error).message); } finally { setBusy(false); }
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    void run(async () => {
      onAreas(await api<IgnoredArea[]>(`/api/captures/${c.id}/ignored-areas`, { body: { ...draft, reason: reason.trim() } }));
      onDraft(null);
      setReason('');
    });
  };
  // Where content moved, the changed regions are placed on a canvas that differs from the screenshot.
  const changes = c.alignment ? [] : c.regions.filter((r) => r.x + r.width <= (c.width ?? 0) && r.y + r.height <= (c.height ?? 0));

  return (
    <section aria-label="Ignored areas" className="max-h-[45%] shrink-0 space-y-2 overflow-auto border-y border-line bg-surface px-3 py-2">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm"><b className="font-semibold">Ignore part of this page.</b> <span className="text-muted">Draw a box on the screenshot. It applies to {c.key} at {c.viewport} from the next run on; for content that keeps moving, mask the element in the scenario instead.</span></p>
        <Button size="sm" onClick={onClose}>Done</Button>
      </div>
      <form onSubmit={save} className="flex flex-wrap items-end gap-2">
        {number('Left', 'x', c.width ?? 0)}{number('Top', 'y', c.height ?? 0)}{number('Width', 'width', c.width ?? 0)}{number('Height', 'height', c.height ?? 0)}
        <Field label="Why (optional)"><Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} placeholder="rotating advert" className="w-48" /></Field>
        <Button variant="primary" disabled={busy || !draft?.width || !draft.height}>Ignore this area</Button>
        {changes.length > 0 && <Button type="button" onClick={() => { onDraft({ ...changes[nextChange % changes.length] }); setNextChange(nextChange + 1); }}>{nextChange && changes.length > 1 ? 'Use the next change' : 'Use the change'}</Button>}
      </form>
      {areas.length > 0 && (
        <ul>
          {areas.map((a) => (
            <li key={a.id} className="flex items-center gap-2 text-sm">
              <span className="min-w-0 flex-1 truncate">{a.width}×{a.height} at {a.x},{a.y} <span className="text-muted">{[a.reason, a.created_by].filter(Boolean).join(' · ')}</span></span>
              <Button size="sm" variant="link" disabled={busy} onClick={() => void run(async () => { await api(`/api/ignored-areas/${a.id}`, { method: 'DELETE' }); await load(); })}>Compare again<span className="sr-only"> {a.width}×{a.height} at {a.x},{a.y}</span></Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** Lies over the screenshot: shows the ignored areas and takes the box that is being drawn. */
export function AreaLayer({ w, h, scale, areas, draft, onDraft }: { w: number; h: number; scale: number; areas: IgnoredArea[]; draft: Box | null; onDraft: (b: Box) => void }) {
  const place = (b: Box) => ({ left: b.x * scale, top: b.y * scale, width: b.width * scale, height: b.height * scale });
  const start = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // The pane underneath would pan.
    e.stopPropagation();
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const at = (ev: { clientX: number; clientY: number }) => {
      const r = el.getBoundingClientRect();
      return { x: Math.min(w, Math.max(0, (ev.clientX - r.left) / scale)), y: Math.min(h, Math.max(0, (ev.clientY - r.top) / scale)) };
    };
    const from = at(e);
    const move = (ev: PointerEvent) => {
      const to = at(ev);
      // Whole pixels, and never less than what was drawn.
      const x = Math.floor(Math.min(from.x, to.x)), y = Math.floor(Math.min(from.y, to.y));
      const box = { x, y, width: Math.ceil(Math.max(from.x, to.x)) - x, height: Math.ceil(Math.max(from.y, to.y)) - y };
      if (box.width > 1 && box.height > 1) onDraft(box);
    };
    const end = () => { el.removeEventListener('pointermove', move); for (const t of ['pointerup', 'pointercancel'] as const) el.removeEventListener(t, end); };
    el.addEventListener('pointermove', move);
    for (const t of ['pointerup', 'pointercancel'] as const) el.addEventListener(t, end);
  };
  return (
    <div data-area-layer className="absolute left-0 top-0 z-10 cursor-crosshair touch-none" style={{ width: w * scale, height: h * scale }} onPointerDown={start} onDoubleClick={(e) => e.stopPropagation()}>
      {areas.map((a) => <div key={a.id} title={a.reason || 'Ignored area'} className="pointer-events-none absolute border border-dashed border-violet-500 bg-violet-500/25" style={place(a)} />)}
      {draft && <div data-area-draft className="pointer-events-none absolute border-2 border-blue-500 bg-blue-500/20" style={place(draft)} />}
    </div>
  );
}
