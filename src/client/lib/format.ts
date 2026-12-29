/** "1 capture", "3 captures". Pass the plural when it is not the singular plus "s". */
export function plural(n: number, singular: string, pluralForm = `${singular}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? singular : pluralForm}`;
}

/** What a scenario run is called: its scenario, and the row of the table it ran. */
export const itemName = (i: { scenario_name: string; row_key: string }) => (i.row_key ? `${i.scenario_name} / ${i.row_key}` : i.scenario_name);

/** "just now", "5 min ago", "2 d ago". Show the full time next to it or as its title. */
export const ago = (s: string | null) => {
  if (!s) return '—';
  const m = Math.round((Date.now() - new Date(s).getTime()) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

/** How a run stands, decided by the server (services/verdict.ts). */
export interface RunOutcome { outcome: string; toReview: number; notPromoted: number; failed: number; missing: number; setAside: number }
/** What a run leaves to do, such as "2 to review, 1 failed"; empty when nothing. */
export const outcomeText = (r: RunOutcome) => [
  r.toReview && `${r.toReview.toLocaleString()} to review`, r.notPromoted && `${r.notPromoted.toLocaleString()} not promoted`, r.failed && `${r.failed.toLocaleString()} failed`, r.missing && `${r.missing.toLocaleString()} not captured`, r.setAside && `${r.setAside.toLocaleString()} set aside`,
].filter(Boolean).join(', ');
