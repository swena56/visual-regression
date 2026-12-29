/** What a project has and lacks on the way to its first useful result, and what is set up but does nothing. */
export interface ProjectSetup {
  address: boolean;
  /** At least one scenario that takes a picture. */
  scenario: boolean;
  captured: boolean;
  approved: boolean;
  /** A schedule, or a run that was started for a commit. */
  automatic: boolean;
  /** The newest run with new screenshots to approve. */
  reviewRunId: string | null;
  /** Set when the last scenario run could not reach the site: what to do about it. */
  unreachable: string | null;
  withoutCapture: { id: string; name: string }[];
  unusedProfiles: string[];
}
