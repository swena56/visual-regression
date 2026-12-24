import { useState } from 'react';
import type { ElementChange, Severity, UnstableElement } from '../../shared/explanation';
import { plural } from '../lib/format';
import { Button, cx, Tag, type Tone } from '../ui';
import type { Box, CaptureDetail, CaptureRow } from './model';

const TONE: Record<Severity, Tone> = { high: 'bad', medium: 'warn', low: 'neutral' };
export const SeverityTag = ({ severity, title }: { severity: Severity; title?: string }) => <Tag tone={TONE[severity]} title={title}>{severity}</Tag>;

const Change = ({ c }: { c: ElementChange }) => <><b className="font-medium">{c.element}</b> {c.detail}</>;

/** One line above the images: how much the change matters, and what it is. While a region is open, what changed there. */
export function ChangeSummary({ c, detail, region, onDetails }: { c: CaptureRow; detail: CaptureDetail | null; region: number | null; onDetails: () => void }) {
  if (c.status !== 'visual_change' || !c.severity || !c.change_element) return null;
  const e = detail?.id === c.id ? detail.explanation : null;
  const at = region === null ? null : e?.regions[region];
  const shown = at !== null && at !== undefined ? e!.changes[at] : null;
  const others = (e?.changes.length ?? 1) + (e?.more ?? 0) - 1;
  return (
    <div className="flex items-start gap-2 text-sm">
      <SeverityTag severity={c.severity} title={e ? `Rated ${c.severity}: ${e.reason}` : undefined} />
      <p aria-live="polite" className="min-w-0 flex-1 break-words">
        {region !== null && e ? <span className="text-muted">Region {region + 1} of {c.regions.length}: </span> : null}
        {shown ? <Change c={shown} /> : region !== null && e ? 'no single element accounts for this area' : <><b className="font-medium">{c.change_element}</b> {c.change_detail}</>}
      </p>
      {others > 0 && <Button size="sm" variant="link" onClick={onDetails} className="-my-1">{plural(others, 'more change')}</Button>}
    </div>
  );
}

/** Every change found in the page. Choosing one shows it on the images. */
export function ChangeList({ c, detail, onShow }: { c: CaptureRow; detail: CaptureDetail | null; onShow: (b: Box) => void }) {
  if (c.status !== 'visual_change') return null;
  const e = detail?.explanation;
  return (
    <section>
      <h3 className="mb-1.5 font-semibold">What changed on the page</h3>
      {!detail ? <p className="text-sm text-muted">…</p> : !e || !c.severity ? (
        <p className="text-sm text-muted">Not known for this capture: the page behind the reference was not recorded. The next run that matches the reference records it.</p>
      ) : (
        <>
          <p className="mb-1.5 flex items-start gap-2 text-sm"><SeverityTag severity={c.severity} /><span className="text-muted">{e.reason}</span></p>
          <ul className="-mx-2">
            {e.changes.map((x, i) => (
              <li key={i}>
                <button onClick={() => onShow(x.box)} title="Show it on the images" className="ctl h-auto w-full rounded-md px-2 py-1 text-left text-sm hover:bg-hover">
                  <span className="block break-words"><Change c={x} /></span>
                  <span className="block text-xs text-muted">{x.component === 'page' ? 'directly on the page' : `in ${x.component}`}</span>
                </button>
                {x.styles && x.styles.length > 1 && (
                  <details className="px-2 pb-1 text-sm">
                    <summary className="text-muted">{plural(x.styles.length, 'style')}</summary>
                    <dl className="mono mt-1 space-y-1">{x.styles.map((s) => <div key={s.property}><dt className="text-muted">{s.property}</dt><dd className="break-words">{s.from || 'none'} → {s.to || 'none'}</dd></div>)}</dl>
                  </details>
                )}
              </li>
            ))}
          </ul>
          {e.more > 0 && <p className="text-sm text-muted">and {e.more} more</p>}
          {e.invisible > 0 && <p className="mt-1 text-sm text-muted">{plural(e.invisible, 'other difference')} on the page changed nothing in the image.</p>}
        </>
      )}
    </section>
  );
}

/** What keeps the page from settling, with a selector to mask it. Masking is left to the reviewer: it hides real changes too. */
export function UnstableElements({ elements, onShow, onEditScript, onMask }: { elements: UnstableElement[]; onShow: (b: Box) => void; onEditScript: () => void; onMask: (selector: string) => void }) {
  const [copied, setCopied] = useState<string | null>(null);
  if (!elements.length) return null;
  const copy = (selector: string) => navigator.clipboard.writeText(selector).then(() => setCopied(selector), () => setCopied(null));
  return (
    <section>
      <h3 className="mb-1.5 font-semibold">What keeps changing</h3>
      <ul className="space-y-2">
        {elements.map((u) => (
          <li key={u.selector} className="text-sm">
            <button onClick={() => onShow(u.box)} title="Show it on the image" className="ctl -mx-2 h-auto w-full rounded-md px-2 py-1 text-left hover:bg-hover"><b className="font-medium">{u.element}</b>: {u.cause}</button>
            <div className="flex items-center gap-2"><code className="mono min-w-0 flex-1 break-all text-muted">{u.selector}</code>
              <Button size="sm" onClick={() => void copy(u.selector)}>{copied === u.selector ? 'Copied' : 'Copy selector'}</Button>
              <Button size="sm" onClick={() => onMask(u.selector)}>Mask<span className="sr-only"> {u.element}</span></Button></div>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-sm text-muted">Make the content fixed if you can. Otherwise mask it; whatever is masked is no longer checked.</p>
      <Button size="sm" className="mt-2" onClick={onEditScript}>Open the scenario</Button>
    </section>
  );
}

/** Messages of one kind, folded away until asked for. */
export function Messages({ title, items, className }: { title: string; items: string[]; className?: string }) {
  if (!items.length) return null;
  return (
    <details className={cx('text-sm', className)}>
      <summary>{title}</summary>
      <ul className="mono mt-1 max-h-48 space-y-1 overflow-auto" tabIndex={0} aria-label={title}>{items.slice(0, 100).map((e, i) => <li key={i} className="break-words">{e}</li>)}{items.length > 100 && <li>and {items.length - 100} more</li>}</ul>
    </details>
  );
}
