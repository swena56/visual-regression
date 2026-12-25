/** How a project's checks have done over a period. Computed by the server (services/insights.ts). */
export interface Week {
  /** Monday, as YYYY-MM-DD in UTC. */
  week: string;
  runs: number; captures: number; changed: number; unstable: number;
  /** Seconds a successful scenario run took. Null when there was none. */
  p50: number | null; p95: number | null;
  /** Decisions made on captures of these runs, and the median seconds from the end of the run to the decision. */
  decided: number; toDecision: number | null;
}
export interface FlakyCheckpoint {
  scenarioId: string; scenario: string; key: string; viewport: string; browser: string;
  captures: number; unstable: number;
  /** Changed once and passed again right after, against the same reference and with the same script. */
  cameAndWent: number;
  /** Settled, but not at the first attempt. */
  retried: number;
  /** The element last seen changing while the page was captured. */
  element: string | null; selector: string | null;
  /** For those that came and went: the elements that differed, at most three. */
  differed: string[];
}
export interface ComponentHealth { component: string; changes: number; checkpoints: number; high: number; promoted: number; rejected: number; pending: number }
export interface Insights {
  days: number;
  weeks: Week[];
  flaky: FlakyCheckpoint[];
  components: ComponentHealth[];
  /** Causes of failed scenario runs, most frequent first. `runs` counts the runs they appeared in. */
  failures: { key: string; text: string; count: number; runs: number; scenarios: string[]; lastRunId: string; lastAt: string }[];
  /** Checkpoints that do not count at the moment. */
  setAside: { scenarioId: string; scenario: string; key: string; reason: string; until: string; by: string }[];
  /** Seconds from the end of a run to the decision on its captures, by a person. */
  review: { decided: number; median: number | null; p90: number | null; waiting: number; oldestWaiting: string | null };
  coverage: { scenarios: number; scenariosRun: number; checkpoints: number; withReference: number; ignoredAreas: number };
}
