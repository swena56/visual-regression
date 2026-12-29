import type { ReactNode } from 'react';
import { AdviceList } from '../components/AdviceList';
import { Timeline } from '../components/Timeline';
import { artifactUrl } from '../lib/api';
import { statusLabel } from '../ui';
import { ChangeList, Messages, UnstableElements } from './WhatChanged';
import { BASELINES, excludedAreas, isCurrentReference, sizeChange, type Box, type CaptureDetail, type CaptureRow } from './model';

function Group({ title, rows }: { title: string; rows: ([string, ReactNode] | false)[] }) {
  return (
    <section>
      <h3 className="mb-1.5 font-semibold">{title}</h3>
      <dl className="grid grid-cols-[7.5rem_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm">
        {rows.filter((r) => r !== false).map(([label, value]) => (
          <div key={label} className="contents"><dt className="text-muted">{label}</dt><dd className="break-words">{value}</dd></div>
        ))}
      </dl>
    </section>
  );
}

/** Everything known about the open capture that is not needed for most decisions. */
export function DetailsPanel({ c, detail, onShow, onEditScript, onMask }: { c: CaptureRow; detail: CaptureDetail | null; /** Points at an area of the images. */ onShow: (b: Box) => void; onEditScript: () => void; onMask: (selector: string) => void }) {
  const later = (value: ReactNode | undefined) => (detail ? value ?? '–' : '…');
  const sha = (s: string | null) => (s ? <a href={artifactUrl(s)!} target="_blank" rel="noreferrer" title={s} className="mono text-link hover:underline">{s.slice(0, 12)}</a> : '–');
  const excluded = excludedAreas(c);
  const d = detail?.diagnostics;
  const errors = d?.pageErrors ?? [];
  return (
    <div className="space-y-5 p-4">
      <ChangeList c={c} detail={detail} onShow={onShow} />
      {!!detail?.stability.advice?.length && <section><h3 className="mb-1.5 font-semibold">Why it does not settle</h3><AdviceList advice={detail.stability.advice} /></section>}
      {detail && <a href={`#/diagnostics?item=${detail.run_item_id}`} className="block w-fit py-1 text-sm text-link hover:underline">All diagnostics of this scenario run</a>}
      <UnstableElements elements={detail?.stability.elements ?? []} onShow={onShow} onEditScript={onEditScript} onMask={onMask} />
      <Group title="Comparison" rows={[
        ['Changed', c.mismatch_pixels === null ? '–' : `${c.mismatch_pixels.toLocaleString()} px${c.mismatch_pct !== null ? ` (${c.mismatch_pct.toFixed(3)}%)` : ''}`],
        ['Regions', c.regions.length],
        ['Allowed', later(detail?.comparison?.maxMismatchPct !== undefined ? `${detail.comparison.maxMismatchPct}%, colour tolerance ${detail.comparison.colorThreshold}` : undefined)],
        !!detail?.comparison?.limits && ['Own limits', `${detail.comparison.limits.reason} (${detail.comparison.limits.by})`],
        ['Size change', sizeChange(c) ?? 'none'],
        ['In ignored areas', c.raw_mismatch_pixels === null || c.mismatch_pixels === null ? '–' : `${(c.raw_mismatch_pixels - c.mismatch_pixels).toLocaleString()} px`],
        ['Reference', c.reference_sha256 ? `r${c.reference_revision}${c.reference_width ? ` · ${c.reference_width}×${c.reference_height}` : ''}` : isCurrentReference(c) ? `this capture (r${c.head_revision})` : 'none yet'],
        !!c.branch && ['Branch', c.branch],
        !!c.baseline && ['Compared with', BASELINES[c.baseline] ?? c.baseline],
      ]} />
      <Group title="Review" rows={[['Decision', statusLabel(c.review_status)], ['Comment', c.review_comment || '–']]} />
      <Group title="Capture" rows={[
        ['Project', c.project_name],
        ['Taken', new Date(c.created_at).toLocaleString()],
        ['Environment', later(detail?.environment)],
        ['Address', later(detail?.base_url)],
        ['Browser', c.browser_key],
        ['Version', later(detail?.browser_version ?? detail?.diagnostics.browserVersion)],
        ['Pixel ratio', later(detail?.stability.deviceScaleFactor)],
        ['Colours', later(detail ? detail.capture_environment?.colorScheme ?? 'light' : undefined)],
        ['Language', later(detail ? detail.capture_environment?.locale ?? 'not recorded' : undefined)],
        ['Duration', c.duration_ms !== null ? `${c.duration_ms} ms` : '–'],
        ['Stability', c.status === 'unstable' ? c.unstable_reason ?? 'unstable' : later(detail?.stability.reason ?? 'stable')],
        ['Attempts', later(detail?.stability.attempts)],
        ['Script revision', later(detail?.stability.scriptRevision?.slice(0, 12))],
      ]} />
      <Group title="Problems on the page" rows={[
        ['Page errors', later(errors.length)],
        ['Console errors', later(detail?.diagnostics.consoleErrors?.length)],
        ['Failed requests', later(detail?.diagnostics.failedRequests?.length)],
      ]} />
      <div className="space-y-1">
        <Messages title="Console errors" items={d?.consoleErrors ?? []} />
        <Messages title="Failed requests" items={d?.failedRequests ?? []} />
        {!!d?.events?.length && <details className="text-sm"><summary>Timeline of this scenario</summary><Timeline events={d.events} className="mt-1" /></details>}
      </div>
      {errors.length > 0 && <ul className="list-disc pl-5 text-sm text-bad">{errors.slice(0, 5).map((e, i) => <li key={i} className="break-words">{e}</li>)}</ul>}
      {excluded.length > 0 && (
        <section>
          <h3 className="mb-1.5 font-semibold">Excluded from comparison</h3>
          <ul className="space-y-1 text-sm">
            {excluded.map((m, i) => <li key={i} className="break-words"><code className="mono">{m.selector}</code> <span className="text-muted">{m.width}×{m.height} at {m.x},{m.y}</span></li>)}
          </ul>
        </section>
      )}
      <Group title="Identifiers" rows={[
        ['Capture', <span key="c" className="mono">{c.id}</span>], ['Run', <span key="r" className="mono">{c.run_id}</span>],
        ['Current image', sha(c.current_sha256)], ['Reference image', sha(c.reference_sha256)], ['Diff image', sha(c.diff_sha256)],
      ]} />
    </div>
  );
}
