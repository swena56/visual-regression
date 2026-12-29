import type { ConsoleEntry, NetworkEntry, TraceEvent } from '../../shared/explanation.js';
import type { Phase, RunEventKind } from '../../shared/execution.js';
import type { CaptureEnvironment } from '../capture/environment.js';
import type { PageSnapshot } from '../capture/snapshot.js';
import type { CompareResult, Rect } from '../compare/compare.js';
import type { LayoutShift, MaskRect, PageSetup, Readiness, ReadinessReport } from '../capture/engine.js';
import type { NetworkMode } from './hostPool.js';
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
  /** Every message on the console, not only errors, and every request. */
  console?: ConsoleEntry[];
  network?: NetworkEntry[];
  environment?: CaptureEnvironment;
  /** Set when the project limits the network: what the limit covers. */
  networkLimit?: 'everything' | 'browser';
  /** Time spent in each phase, in milliseconds. */
  phases?: Partial<Record<Phase, number>>;
  /** What `preparing` was spent on, in milliseconds, in this order. */
  start?: StartTimes;
  /** What the scenario reported before its process was stopped, when it could not report in full. */
  partial?: boolean;
  /** The line of the script that failed, and the step when the visual builder wrote it. */
  failedAt?: { step?: string; line?: number; source?: string };
}

/**
 * `turn`: waiting until another scenario had started. `process`: until the script's process was there. `script`: loading it.
 * `browser`: until it was open. `page`: a page with the project's settings. `testData`: resetting it.
 */
export type StartTimes = Partial<Record<'turn' | 'process' | 'script' | 'browser' | 'page' | 'testData', number>>;

/** Infrastructure problem: the browser died or the worker lost its environment. Retryable. */
export class InfraError extends Error {
  constructor(message: string, public diagnostics?: Diagnostics) { super(message); }
}
/** The scenario script failed. Not retried. */
export class ScriptError extends Error {
  /** The page when it failed: its image and its HTML. */
  screenshot?: Buffer;
  dom?: string;
  constructor(message: string, public diagnostics?: Diagnostics) { super(message); }
}
/** The scenario used up its time. */
export class TimeoutError extends ScriptError {}
export type ErrorKind = 'script' | 'infra' | 'timeout';
export const kindOf = (err: unknown): ErrorKind => (err instanceof TimeoutError ? 'timeout' : err instanceof ScriptError ? 'script' : 'infra');
export const errorOf = (kind: ErrorKind, message: string, d?: Diagnostics) => new ({ script: ScriptError, infra: InfraError, timeout: TimeoutError }[kind])(message, d);

export interface ScenarioJob {
  scriptFile: string;
  /** The step group to run before the script, compiled. */
  start?: { group: string; source: string };
  setup: PageSetup;
  baseUrl: string;
  /** Accept any certificate, in the browser and for the test data request. */
  ignoreCertificateErrors: boolean;
  env: Record<string, string>;
  /** The row of the scenario's table that this run is for. */
  row: Record<string, string> | null;
  timeoutMs: number;
  policy: StabilityPolicy;
  /** Sign-in profiles without their passwords; the password is requested when a profile is used. */
  authProfiles: Record<string, Omit<AuthProfile, 'passwordCipher'>>;
  chromiumPath?: string;
  readiness: Readiness;
  /** The only hosts the browser may reach; null for all. */
  allowedHosts: string[] | null;
  /** Who enforces that list: a proxy outside the sandbox, for everything, or the browser, for pages only. */
  network: NetworkMode;
  /** Called before the script starts, to put the application's data into a known state. */
  testData?: { url: string; method: string; headers: Record<string, string> };
  /** Take a small screenshot before every step, for the case that the scenario fails. */
  stepScreenshots: boolean;
  /** More patterns to take out of everything that is recorded. */
  redact: string[];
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
  environment: CaptureEnvironment;
  readiness: ReadinessReport;
  shifts: LayoutShift[];
  /** Only for a page that did not settle. */
  dom: string | null;
}

export interface Rpc {
  credential: { args: string; result: string };
  reference: { args: string; result: ReferenceAnswer };
  record: { args: CheckpointResult; result: null };
}

/** Exit code of a process that was started in advance and whose browser ended before a scenario came. */
export const IDLE_EXIT = 75;

export type ToHost =
  /** Open the browser already; the scenario follows later. */
  | { type: 'prepare'; chromiumPath?: string }
  | { type: 'start'; job: ScenarioJob; /** When it was sent. The process may still have to come up. */ at: number }
  | { type: 'reply'; id: number; ok: true; value: unknown }
  | { type: 'reply'; id: number; ok: false; kind: ErrorKind; message: string };

export type FromHost =
  /** Sent when it opens, and again when a scenario starts in it. */
  | { type: 'browser'; pid: number | undefined; version: string }
  /** The script is about to run; its time limit starts now. */
  | { type: 'running'; start: StartTimes }
  | { type: 'phase'; phase: Phase }
  /** Something for the live log, sent as it happens. */
  | { type: 'event'; kind: RunEventKind; text: string }
  /** The page before a step, as a small JPEG. Sent at once, so it is there even when the process has to be killed. */
  | { type: 'shot'; name: string; at: number; image: Buffer }
  | { type: 'request'; id: number; method: keyof Rpc; args: unknown }
  /** The script failed; the process takes a last look at the page before it ends. */
  | { type: 'failing'; kind: ErrorKind; message: string }
  | { type: 'done'; diagnostics: Diagnostics; error?: { kind: ErrorKind; message: string }; screenshot?: Buffer; dom?: string };
