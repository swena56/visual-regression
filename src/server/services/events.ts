import type { RunEventKind } from '../../shared/execution.js';
import type { Queryable } from './runs.js';

export interface NewEvent { kind: RunEventKind; text: string; at?: number }
export interface EventSource { itemId?: string | null; attempt?: number | null; worker?: string | null }

/**
 * Adds lines to a run's log. The numbers come from the run's row, which stays locked until the transaction ends: lines
 * become visible in the order of their numbers, whichever worker writes them. In a transaction that also changes run
 * items, lock the run first (lockRun), as cancelling and retrying do; the other order can deadlock.
 */
export async function appendEvents(q: Queryable, runId: string, from: EventSource, events: NewEvent[]): Promise<void> {
  if (!events.length) return;
  await q.query(
    `WITH r AS (UPDATE runs SET event_seq = event_seq + $2 WHERE id = $1 RETURNING event_seq)
     INSERT INTO run_events (run_id, seq, item_id, at, kind, text, attempt, worker)
     SELECT $1, r.event_seq - $2 + e.n, $3, to_timestamp(e.at / 1000.0), e.kind, e.text, $4, $5
       FROM r, unnest($6::text[], $7::text[], $8::float8[]) WITH ORDINALITY AS e(kind, text, at, n)`,
    [runId, events.length, from.itemId ?? null, from.attempt ?? null, from.worker ?? null,
      events.map((e) => e.kind), events.map((e) => e.text.slice(0, 1000)), events.map((e) => e.at ?? Date.now())]);
}

export const lockRun = (q: Queryable, runId: string): Promise<unknown> => q.query('SELECT 1 FROM runs WHERE id = $1 FOR UPDATE', [runId]);
