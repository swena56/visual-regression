import type { TraceEvent } from '../../shared/explanation.js';
import type { PageSnapshot } from '../capture/snapshot.js';
import type { CompareResult, Rect } from '../compare/compare.js';
import type { MaskRect, PageSetup } from '../capture/engine.js';
import type { StabilityPolicy, StabilityReport } from '../capture/stability.js';
import type { AuthProfile, ProjectSettingsT } from '../routes/schemas.js';

/*
 * Messages between the server and the process that runs one scenario (scriptHost.ts). The script process has no
 * database access and none of the server's secrets in its environment; whatever it needs, it asks for here.
 */

export interface Diagnostics {
  browserVersion?: string;
  consoleErrors: string[];
  failedRequests: string[];
  /** Pages the script opened that the server answered with an error (404, 500, ...). They are still captured. */
  pageHttpErrors?: string[];
  pageErrors: string[];
  logs: string[];
  stepTimings?: Record<string, number>;
  /** Everything above in the order it happened, with the steps, navigations and checkpoints in between. */
  events?: TraceEvent[];
  /** The line of the script that failed, and the step when the visual builder wrote it. */
  failedAt?: { step?: string; line?: number; source?: string };
}

/** Infrastructure problem: the browser died or the worker lost its environment. Retryable. */
export class InfraError extends Error {
  constructor(message: string, public diagnostics?: Diagnostics) { super(message); }
}
/** The scenario script failed or timed out. Not retried. */
export class ScriptError extends Error {
  /** A screenshot of the page when it failed. */
  screenshot?: Buffer;
  constructor(message: string, public diagnostics?: Diagnostics) { super(message); }
}
export type ErrorKind = 'script' | 'infra';
export const kindOf = (err: unknown): ErrorKind => (err instanceof ScriptError ? 'script' : 'infra');
export const errorOf = (kind: ErrorKind, message: string, d?: Diagnostics) => (kind === 'script' ? new ScriptError(message, d) : new InfraError(message, d));

export interface ScenarioJob {
  scriptFile: string;
  /** The step group to run before the script, compiled. */
  start?: { group: string; source: string };
  setup: PageSetup;
  baseUrl: string;
  env: Record<string, string>;
  timeoutMs: number;
  policy: StabilityPolicy;
  /** Sign-in profiles without their passwords; the password is requested when a profile is used. */
  authProfiles: Record<string, Omit<AuthProfile, 'passwordCipher'>>;
  chromiumPath?: string;
}

/** What a checkpoint is compared with. `token` ties the later result to this exact reference. */
export interface ReferenceAnswer {
  token: number; image: Buffer | null; ignoreRegions: Rect[];
  /** The project's comparison settings with the checkpoint's own limits. */
  comparison: ProjectSettingsT['comparison'];
}

export interface CheckpointResult {
  token: number;
  frame: Buffer;
  report: Omit<StabilityReport, 'frame'>;
  comparison: CompareResult | null;
  ignoreRegions: Rect[];
  maskSelectors: string[];
  maskRects: MaskRect[];
  durationMs: number;
  /** The page as captured. For a page that did not settle, also a moment later, to see what keeps changing. */
  snapshot: PageSnapshot | null;
  later: PageSnapshot | null;
}

export interface Rpc {
  credential: { args: string; result: string };
  reference: { args: string; result: ReferenceAnswer };
  record: { args: CheckpointResult; result: null };
}

export type ToHost =
  | { type: 'start'; job: ScenarioJob }
  | { type: 'reply'; id: number; ok: true; value: unknown }
  | { type: 'reply'; id: number; ok: false; kind: ErrorKind; message: string };

export type FromHost =
  | { type: 'browser'; pid: number | undefined; version: string }
  /** The script is about to run; its time limit starts now. */
  | { type: 'running' }
  | { type: 'request'; id: number; method: keyof Rpc; args: unknown }
  /** The script failed; the process takes a last look at the page before it ends. */
  | { type: 'failing'; message: string }
  | { type: 'done'; diagnostics: Diagnostics; error?: { kind: ErrorKind; message: string }; screenshot?: Buffer };
