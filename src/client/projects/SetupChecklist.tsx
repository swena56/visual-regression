import { useEffect, useState } from 'react';
import type { ProjectSetup } from '../../shared/setup';
import { api } from '../lib/api';
import type { Navigate } from '../lib/prefs';
import { Button, Card, cx, Notice } from '../ui';

/** What is left to do until a project gives results by itself, and what is set up but does nothing. Gone once there is neither. */
export function SetupChecklist({ projectId, version, navigate, onAddPages, onRun, onAfterDeploy, onOpenScenario }: {
  projectId: string; /** Changes whenever the project was loaded again. */ version: unknown; navigate: Navigate;
  onAddPages: () => void; onRun: () => void; onAfterDeploy: () => void; onOpenScenario: (id: string) => void;
}) {
  const [setup, setSetup] = useState<ProjectSetup | null>(null);
  const key = `vr.setup-hidden.${projectId}`;
  const [hidden, setHidden] = useState(() => localStorage.getItem(key) === '1');
  useEffect(() => {
    let alive = true;
    // Of help, but not needed: the page works without it.
    api<ProjectSetup>(`/api/projects/${projectId}/setup`).then((s) => { if (alive) setSetup(s); }).catch(() => undefined);
    return () => { alive = false; };
  }, [projectId, version]);
  if (!setup) return null;

  const settings = () => navigate(`/projects?id=${projectId}&tab=settings`);
  type Go = { label: string; go: () => void };
  const steps: { done: boolean; text: string; note?: string | null; action?: Go; other?: Go }[] = [
    { done: setup.address && !setup.unreachable, text: 'The address of the site works', note: setup.unreachable, action: { label: 'Open settings', go: settings } },
    { done: setup.scenario, text: 'A scenario takes a picture of a page', action: { label: 'Add pages', go: onAddPages } },
    { done: setup.captured, text: 'A run has taken pictures', action: setup.scenario ? { label: 'Run all scenarios', go: onRun } : undefined },
    { done: setup.approved, text: 'The first pictures are approved as references', action: setup.reviewRunId ? { label: 'Review them', go: () => navigate(`/review?runId=${setup.reviewRunId}&new=1`) } : undefined },
    { done: setup.automatic, text: 'Runs start by themselves, on a schedule or after a deploy', action: { label: 'Run after a deploy', go: onAfterDeploy }, other: { label: 'Add a schedule', go: () => navigate('/dashboard') } },
  ];
  const left = steps.filter((s) => !s.done);
  return (
    <>
      {left.length > 0 && !hidden && (
        <Card className="p-4">
          <section aria-label="Setup">
            <div className="flex items-center justify-between gap-3"><h2 className="font-semibold">Setup: {steps.length - left.length} of {steps.length} done</h2>
              <Button size="sm" variant="ghost" onClick={() => { localStorage.setItem(key, '1'); setHidden(true); }}>Hide<span className="sr-only"> the setup list</span></Button></div>
            <ol className="mt-1">
              {steps.map((s) => (
                <li key={s.text} className="flex flex-wrap items-center gap-x-3 py-1">
                  <span aria-hidden className={cx('w-4 text-center', s.done ? 'text-ok' : 'text-muted')}>{s.done ? '✓' : '○'}</span>
                  <span className={cx('min-w-0 flex-1', s.done && 'text-muted')}>{s.text}<span className="sr-only">: {s.done ? 'done' : 'to do'}</span>{!s.done && s.note && <span className="block text-sm text-warn">{s.note}</span>}</span>
                  {/* Only the next step stands out; the later ones may need it first. */}
                  {!s.done && s.action && <Button size="sm" variant={s === left[0] ? 'secondary' : 'ghost'} onClick={s.action.go}>{s.action.label}</Button>}
                  {!s.done && s.other && <Button size="sm" variant="ghost" onClick={s.other.go}>{s.other.label}</Button>}
                </li>
              ))}
            </ol>
          </section>
        </Card>
      )}
      {setup.withoutCapture.length > 0 && (
        <Notice tone="warn">These scenarios never take a picture, so they check nothing: {setup.withoutCapture.map((s, i) => <span key={s.id}>{i > 0 && ', '}<button onClick={() => onOpenScenario(s.id)} className="ctl underline">{s.name}</button></span>)}. Add a checkpoint step.</Notice>
      )}
      {setup.unusedProfiles.length > 0 && setup.scenario && (
        <Notice tone="info">No scenario uses the sign-in profile {setup.unusedProfiles.map((n) => `“${n}”`).join(', ')}. Pages that need a sign-in show their login page until a scenario has the “Sign in with profile” step.</Notice>
      )}
    </>
  );
}
