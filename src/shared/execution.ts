/** The life of one scenario run (a scenario at one screen size), as the server, the workers and the pages see it. */

export const PHASES = ['preparing', 'executing', 'stabilizing', 'comparing', 'finalizing'] as const;
export type Phase = (typeof PHASES)[number];

/** `run_items.status`. */
export const ITEM_STATUSES = ['queued', 'running', 'done', 'script_failure', 'infra_failure', 'timed_out', 'cancelled'] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
/** Finished without a result that can be trusted. */
export const FAILED_STATUSES: readonly ItemStatus[] = ['script_failure', 'infra_failure', 'timed_out'];
export const TERMINAL_STATUSES: readonly ItemStatus[] = ['done', ...FAILED_STATUSES, 'cancelled'];
export const isFailed = (status: string): boolean => (FAILED_STATUSES as readonly string[]).includes(status);
export const isTerminal = (status: string): boolean => (TERMINAL_STATUSES as readonly string[]).includes(status);

export type ExecutionState = 'queued' | Phase | 'completed' | 'failed' | 'cancelled' | 'timed_out';

/** The one state people see, from the two columns that store it. */
export function executionState(status: string, phase: string | null): ExecutionState {
  if (status === 'running') return (phase as Phase | null) ?? 'preparing';
  if (status === 'done') return 'completed';
  if (status === 'script_failure' || status === 'infra_failure') return 'failed';
  return status as ExecutionState;
}

const ENDS: ExecutionState[] = ['failed', 'cancelled', 'timed_out'];
/**
 * What may follow what. Every running state can also go back to `queued`: the worker was lost or is stopping. A checkpoint
 * goes through stabilizing and comparing, and back to executing for the rest of the script. Terminal states lead nowhere,
 * which the database enforces as well (migration 022).
 */
export const TRANSITIONS: Record<ExecutionState, readonly ExecutionState[]> = {
  // Failed without having run: the site could not be reached, as others of the run found out.
  queued: ['preparing', 'cancelled', 'failed'],
  preparing: ['executing', 'finalizing', 'queued', ...ENDS],
  executing: ['stabilizing', 'finalizing', 'queued', ...ENDS],
  stabilizing: ['comparing', 'executing', 'finalizing', 'queued', ...ENDS],
  comparing: ['executing', 'finalizing', 'queued', ...ENDS],
  finalizing: ['completed', 'queued', ...ENDS],
  completed: [], failed: [], cancelled: [], timed_out: [],
};
export const canFollow = (from: ExecutionState, to: ExecutionState): boolean => TRANSITIONS[from].includes(to);

/** One line of a run's live log. `state` lines name the new state; `retry` lines say why an attempt did not count. */
export type RunEventKind = 'state' | 'retry' | 'step' | 'navigate' | 'checkpoint' | 'console' | 'error' | 'request' | 'log';
export interface RunEvent { seq: number; item_id: string | null; at: string; kind: RunEventKind; text: string; attempt: number | null; worker: string | null }
