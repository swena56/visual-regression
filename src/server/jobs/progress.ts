import { canFollow, executionState, type ExecutionState, type Phase, type RunEventKind } from '../../shared/execution.js';
import { withTx, type Db } from '../db/index.js';
import { appendEvents, lockRun, type NewEvent } from '../services/events.js';
import type { RunItemRow } from './executor.js';

/** What an execution tells while it is going on. */
export interface Progress {
  phase(phase: Phase): void;
  event(kind: RunEventKind, text: string): void;
  /** Takes secrets out of everything that is written from now on. */
  redactWith(redact: (s: string) => string): void;
}
export const NO_PROGRESS: Progress = { phase: () => undefined, event: () => undefined, redactWith: () => undefined };

const FLUSH_MS = 400;
/** Lines of one attempt. A page that logs without end must not fill the database; steps and states always get through. */
const MAX_LINES = 400;

/**
 * Writes the progress of one claim in batches, so a busy page costs a few statements per second. Losing a batch never
 * affects the result: the execution goes on, and the next batch says where it stands.
 */
export class ProgressWriter implements Progress {
  private state: ExecutionState = 'preparing';
  private step: string | null = null;
  private dirty = false;
  private pending: NewEvent[] = [];
  private lines = 0;
  private redact: (s: string) => string = (s) => s;
  private flushing: Promise<void> = Promise.resolve();
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly db: Db, private readonly item: RunItemRow & { attempts: number }, private readonly log: (m: string) => void) {
    this.timer = setInterval(() => void this.flush(), FLUSH_MS);
    this.timer.unref();
  }

  redactWith(redact: (s: string) => string): void { this.redact = redact; }

  phase(phase: Phase): void {
    const next = executionState('running', phase);
    if (next === this.state) return;
    if (!canFollow(this.state, next)) { this.log(`${this.item.id}: ignored the step from ${this.state} to ${next}`); return; }
    this.state = next;
    this.dirty = true;
    // The way through each checkpoint is on the item itself; in the log it would hide everything else.
    if (next === 'finalizing') this.pending.push({ kind: 'state', text: next, at: Date.now() });
  }

  event(kind: RunEventKind, text: string): void {
    if (kind === 'step') { this.step = text; this.dirty = true; }
    const own = kind === 'step' || kind === 'checkpoint' || kind === 'navigate';
    if (this.lines >= (own ? MAX_LINES * 2 : MAX_LINES)) return;
    this.lines++;
    this.pending.push({ kind, text, at: Date.now() });
  }

  flush(): Promise<void> {
    if (!this.dirty && !this.pending.length) return this.flushing;
    const events = this.pending.map((e) => ({ ...e, text: this.redact(e.text) }));
    const { state } = this;
    const step = this.step && this.redact(this.step).slice(0, 300);
    this.pending = [];
    this.dirty = false;
    this.flushing = this.flushing.then(() => withTx(this.db, async (tx) => {
      await lockRun(tx, this.item.run_id);
      const mine = await tx.query(
        `UPDATE run_items SET phase = $3, current_step = $4 WHERE id = $1 AND lease_id = $2 AND status = 'running'`, [this.item.id, this.item.lease_id, state, step]);
      if (mine.rowCount) await appendEvents(tx, this.item.run_id, { itemId: this.item.id, attempt: this.item.attempts, worker: this.item.worker_id }, events);
    })).catch((err: Error) => this.log(`${this.item.id}: progress could not be written: ${err.message}`));
    return this.flushing;
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
  }
}
