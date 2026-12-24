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
}

/** Infrastructure problem: the browser died or the worker lost its environment. Retryable. */
export class InfraError extends Error {
  constructor(message: string, public diagnostics?: Diagnostics) { super(message); }
}
/** The scenario script failed or timed out. Not retried. */
export class ScriptError extends Error {
  constructor(message: string, public diagnostics?: Diagnostics) { super(message); }
}
export type ErrorKind = 'script' | 'infra';
export const kindOf = (err: unknown): ErrorKind => (err instanceof ScriptError ? 'script' : 'infra');
export const errorOf = (kind: ErrorKind, message: string, d?: Diagnostics) => (kind === 'script' ? new ScriptError(message, d) : new InfraError(message, d));

export interface ScenarioJob {
  scriptFile: string;
  setup: PageSetup;
  baseUrl: string;
  env: Record<string, string>;
  timeoutMs: number;
  policy: StabilityPolicy;
  comparison: ProjectSettingsT['comparison'];
  /** Sign-in profiles without their passwords; the password is requested when a profile is used. */
  authProfiles: Record<string, Omit<AuthProfile, 'passwordCipher'>>;
  chromiumPath?: string;
}

/** What a checkpoint is compared with. `token` ties the later result to this exact reference. */
export interface ReferenceAnswer { token: number; image: Buffer | null; ignoreRegions: Rect[] }

export interface CheckpointResult {
  token: number;
  frame: Buffer;
  report: Omit<StabilityReport, 'frame'>;
  comparison: CompareResult | null;
  ignoreRegions: Rect[];
  maskSelectors: string[];
  maskRects: MaskRect[];
  durationMs: number;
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
  | { type: 'done'; diagnostics: Diagnostics; error?: { kind: ErrorKind; message: string } };
