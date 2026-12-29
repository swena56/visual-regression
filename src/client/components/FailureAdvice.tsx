import { adviceFor, type FailureAdvice } from '../../shared/advice';
import { cx } from '../ui';

const LINK = { settings: 'Open the project settings', access: 'Open sign-in', scenario: 'Open the scenario' } as const;

/** What to do about an error, with a way there. Nothing for an error no rule knows. */
export function WhatToDo({ error, projectId, scenarioId, className }: { error: string | null; projectId: string; scenarioId?: string; className?: string }) {
  const advice: FailureAdvice | null = adviceFor(error);
  if (!advice) return null;
  // A failure many scenarios share belongs to none of them.
  const where = advice.where === 'scenario' && !scenarioId ? undefined : advice.where;
  const query = new URLSearchParams({ id: projectId, ...(where === 'scenario' ? { scenario: scenarioId! } : where ? { tab: where } : {}) });
  return <div className={cx('break-words text-sm', className)}><b className="font-semibold">What to do:</b> {advice.text}{where && <> <a href={`#/projects?${query}`} className="text-link underline">{LINK[where]}</a></>}</div>;
}
