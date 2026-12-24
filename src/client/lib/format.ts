/** "1 capture", "3 captures". Pass the plural when it is not the singular plus "s". */
export function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? singular : pluralForm}`;
}

/** How a run stands, decided by the server (services/verdict.ts). */
export interface RunOutcome { outcome: string; toReview: number; notPromoted: number; failed: number; missing: number; setAside: number }
/** What a run leaves to do, such as "2 to review, 1 failed"; empty when nothing. */
export const outcomeText = (r: RunOutcome) => [
  r.toReview && `${r.toReview.toLocaleString()} to review`, r.notPromoted && `${r.notPromoted.toLocaleString()} not promoted`, r.failed && `${r.failed.toLocaleString()} failed`, r.missing && `${r.missing.toLocaleString()} not captured`, r.setAside && `${r.setAside.toLocaleString()} set aside`,
].filter(Boolean).join(', ');
