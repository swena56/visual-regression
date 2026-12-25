import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { Button, Cell, Check, Dialog, Input, Loading, Notice, Row, StatusBadge, Table } from '../ui';

interface PreviewRow {
  captureId: string; scenarioName: string; captureKey: string; viewport: string; status: string; eligible: boolean;
  reasons: string[]; expectedRevision: number; currentReferenceRevision: number; currentReferenceSha256: string | null; proposedSha256: string | null;
  mismatchPct: number | null; scriptRevision: string | null; branch: string; newRevision: number; reviewStatus: string; environmentChanges: string[];
}

export function PromoteDialog({ captureIds, approveFirst, onClose, onDone }: {
  captureIds: string[]; approveFirst: boolean; onClose: () => void; onDone: (n: number, ids: string[]) => void;
}) {
  const [preview, setPreview] = useState<PreviewRow[] | null>(null);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [conflict, setConflict] = useState<{ captureId: string; reason: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The parent passes a new array on every render; the ids themselves decide whether to ask again.
  const idList = captureIds.join(',');
  const loadPreview = useCallback(() => {
    api<{ items: PreviewRow[] }>('/api/promotions/preview', { body: { captureIds: idList.split(',').filter(Boolean) } })
      .then((r) => setPreview(r.items)).catch((e: Error) => setError(e.message));
  }, [idList]);
  useEffect(() => { loadPreview(); }, [loadPreview]);

  const eligible = (preview ?? []).filter((p) => p.eligible);
  const excluded = (preview ?? []).filter((p) => !p.eligible);
  const newCount = eligible.filter((p) => p.currentReferenceRevision === 0).length;
  const moved = eligible.filter((p) => p.environmentChanges.length > 0);
  const branches = [...new Set(eligible.map((p) => p.branch))];

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      if (approveFirst && eligible.length) {
        await api('/api/captures/review', { body: { captureIds: eligible.map((p) => p.captureId), decision: 'approved', comment: '', expected: Object.fromEntries(eligible.map((p) => [p.captureId, p.reviewStatus])) } });
      }
      await api('/api/promotions', {
        body: {
          items: eligible.map((p) => ({ captureId: p.captureId, expectedRevision: p.expectedRevision, expectedReview: approveFirst ? 'approved' : p.reviewStatus })),
          comment, acceptEnvironmentChange: accepted,
        },
      });
      onDone(eligible.length, eligible.map((p) => p.captureId));
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setConflict(e.details ?? []);
        setError('Nothing was promoted. Somebody else decided meanwhile, a reference changed, or a capture was not eligible. Review the list and try again.');
        loadPreview();
      } else {
        setError((e as Error).message);
      }
    } finally {
      setBusy(false);
    }
  };

  // Enter confirms (the comment field has focus when the dialog opens); Escape is handled by the dialog.
  // A focused button keeps its own Enter behaviour, so Enter on Cancel still cancels.
  const canConfirm = !busy && preview !== null && eligible.length > 0 && (accepted || moved.length === 0);
  // Updated together with the screen, so an Enter pressed the moment the list appears is not lost.
  const onEnter = useRef<() => void>(() => undefined);
  useLayoutEffect(() => { onEnter.current = () => { if (canConfirm) void confirm(); }; });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      if (e.target instanceof HTMLButtonElement) return;
      e.preventDefault();
      onEnter.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const what = `${eligible.length} reference${eligible.length === 1 ? '' : 's'}`;
  return (
    <Dialog size="lg" label="Promote to reference" title={approveFirst ? 'Approve and promote to reference' : 'Promote to reference'} onClose={onClose}
      description="Each capture below replaces its reference as a new revision. Earlier revisions stay in history, and other references are not touched."
      footer={(
        <>
          <Input autoFocus value={comment} onChange={(e) => setComment(e.target.value)} aria-label="Approval comment" placeholder="Comment, stored in the reference history" className="w-full sm:w-auto sm:flex-1" />
          <Button onClick={onClose} title="Esc">Cancel</Button>
          <Button variant="primary" onClick={confirm} disabled={!canConfirm} title="Enter">{approveFirst ? 'Approve and promote' : 'Promote'} {what}</Button>
        </>
      )}>
      <div className="space-y-3">
        {error && <Notice tone="bad">{error}{conflict && conflict.length > 0 && <ul className="list-disc pl-5">{conflict.map((c) => <li key={c.captureId}>{c.reason}</li>)}</ul>}</Notice>}
        {branches.some(Boolean) && <Notice tone="info">This changes the references of {branches.map((b) => (b ? `branch “${b}”` : 'the default branch')).join(' and ')} only.</Notice>}
        {moved.length > 0 && (
          <Notice tone="warn"><b>{moved.length === 1 ? '1 image was' : `${moved.length} images were`} made in another environment than the reference.</b> Part of the difference may come from that and not from your change.
            <ul className="list-disc pl-5">{[...new Set(moved.flatMap((p) => p.environmentChanges))].slice(0, 8).map((x) => <li key={x} className="break-words">{x}</li>)}</ul>
            <Check checked={accepted} onChange={(e) => setAccepted(e.target.checked)} label="Use the new environment for these references from now on" className="mt-1" />
          </Notice>
        )}
        {!preview && !error && <Loading what="the list" />}
        {preview && (
          <>
            <p><b>{eligible.length}</b> to promote · <b>{newCount}</b> new · <b>{eligible.length - newCount}</b> existing updated · <b>{excluded.length}</b> excluded</p>
            <Table head={['Scenario · checkpoint', 'Viewport', 'Status', 'Reference', 'Result']}>
              {preview.map((p) => (
                <Row key={p.captureId}>
                  <Cell className="font-medium">{p.scenarioName} · {p.captureKey}</Cell>
                  <Cell label="Viewport">{p.viewport}</Cell>
                  <Cell label="Status"><StatusBadge status={p.status} /></Cell>
                  <Cell label="Reference" title={p.proposedSha256 ?? undefined}>{p.currentReferenceRevision === 0 ? 'none' : `r${p.currentReferenceRevision}`} → r{p.newRevision}</Cell>
                  <Cell label="Result">{p.eligible ? <span className="text-ok">ready</span> : <span className="text-bad">{p.reasons.join('; ')}</span>}</Cell>
                </Row>
              ))}
            </Table>
            {excluded.length > 0 && <Notice tone="warn">{excluded.length === 1 ? '1 capture is' : `${excluded.length} captures are`} excluded and will not be promoted.</Notice>}
          </>
        )}
      </div>
    </Dialog>
  );
}
