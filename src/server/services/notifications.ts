import { createHmac, randomUUID } from 'node:crypto';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';
import { mainCause, runOutcomes, type RunOutcome } from './verdict.js';

export type NotifyConfig = Pick<Config, 'notifyWebhookUrl' | 'notifyWebhookSecret' | 'notifyFormat' | 'notifyRuns' | 'publicUrl'>;

export interface Payload {
  /** The whole message in plain words. */
  text: string;
  /** Where to look, when PUBLIC_URL is set. */
  url?: string;
  project?: string;
  environment?: string;
  run?: { id: string } & RunOutcome;
  error?: string;
  /** What most of the failed scenario runs have in common. */
  cause?: { text: string; count: number };
}

/** With the pauses below this keeps trying for about nine hours, long enough for a receiver that is down overnight. */
const MAX_ATTEMPTS = 14;
const REQUEST_TIMEOUT_MS = 10_000;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What is wrong with a finished run, or null when nobody has to do anything. */
function problem(o: RunOutcome): string | null {
  const parts = [
    ...(o.failed ? [`${plural(o.failed, 'scenario run')} failed`] : []),
    ...(o.missing ? [`${plural(o.missing, 'approved page')} not captured`] : []),
    ...(o.toReview ? [`${plural(o.toReview, 'capture')} to review`] : []),
  ];
  if (o.outcome === 'failed' || o.outcome === 'incomplete' || o.outcome === 'needs_review') return parts.join(', ') || 'the run did not check everything';
  return null;
}

/**
 * Finds what people should hear about and queues one message for each: finished runs that need attention, schedules
 * that could not start a run, and failed backups or clean-ups. Marking and queueing happen in one transaction with the
 * rows locked, so several servers never queue the same thing twice. Returns how many messages were queued.
 */
export async function queueNotifications(db: Db, config: NotifyConfig): Promise<number> {
  const link = (hash: string) => (config.publicUrl ? { url: `${config.publicUrl}/#${hash}` } : {});
  return withTx(db, async (tx) => {
    const messages: { event: string; payload: Payload }[] = [];

    // Older runs are left alone, so turning notifications on does not send the backlog.
    const runs = (await tx.query<{ id: string; environment: string; project: string }>(
      `UPDATE runs r SET notify_checked = true FROM projects p
        WHERE p.id = r.project_id AND r.id IN (
          SELECT id FROM runs WHERE NOT notify_checked AND status = 'completed' AND finished_at > now() - interval '1 day'
             AND ($1 OR requested_by LIKE 'schedule:%')
           ORDER BY finished_at LIMIT 50 FOR UPDATE SKIP LOCKED)
        RETURNING r.id, r.environment, p.name AS project`, [config.notifyRuns === 'all'])).rows;
    const outcomes = await runOutcomes(db, runs.map((r) => r.id));
    for (const r of runs) {
      const outcome = outcomes.get(r.id);
      const what = outcome && problem(outcome);
      if (!what) continue;
      const cause = outcome!.failed > 1 ? await mainCause(db, r.id) : null;
      const why = cause ? `. ${cause.count === outcome!.failed ? 'All' : cause.count} of the failures: ${cause.text.slice(0, 300)}` : '';
      messages.push({
        event: 'run.needs_attention',
        payload: { text: `${r.project} / ${r.environment}: ${what}${why}`, ...link(`/runs?id=${r.id}`), project: r.project, environment: r.environment, run: { id: r.id, ...outcome }, ...(cause ? { cause } : {}) },
      });
    }

    await tx.query('UPDATE schedules SET problem_notified = false WHERE problem_notified AND last_error IS NULL');
    const schedules = (await tx.query<{ environment: string; project: string; last_error: string }>(
      `UPDATE schedules s SET problem_notified = true FROM projects p
        WHERE p.id = s.project_id AND s.id IN (
          SELECT id FROM schedules WHERE enabled AND last_error IS NOT NULL AND NOT problem_notified FOR UPDATE SKIP LOCKED)
        RETURNING s.environment, p.name AS project, s.last_error`)).rows;
    for (const s of schedules) {
      messages.push({
        event: 'schedule.failed',
        payload: { text: `${s.project} / ${s.environment}: the scheduled run could not start: ${s.last_error}`, ...link('/'), project: s.project, environment: s.environment, error: s.last_error },
      });
    }

    // A task that is running again (finished_at is empty) still holds the error of the time before.
    await tx.query('UPDATE maintenance SET problem_notified = false WHERE problem_notified AND error IS NULL');
    const tasks = (await tx.query<{ task: string; error: string }>(
      `UPDATE maintenance SET problem_notified = true WHERE task IN (
         SELECT task FROM maintenance WHERE error IS NOT NULL AND finished_at IS NOT NULL AND NOT problem_notified FOR UPDATE SKIP LOCKED)
       RETURNING task, error`)).rows;
    for (const t of tasks) {
      messages.push({
        event: 'maintenance.failed',
        payload: { text: t.task === 'integrity' ? `The check of the reference images found a problem: ${t.error}` : `The automatic ${t.task === 'backup' ? 'backup' : 'clean-up'} failed: ${t.error}`, ...link('/admin'), error: t.error },
      });
    }

    for (const m of messages) await tx.query('INSERT INTO notifications (event, payload) VALUES ($1, $2)', [m.event, JSON.stringify(m.payload)]);
    return messages.length;
  });
}

/** Sends what is queued. A message that cannot be delivered is retried with growing pauses. Returns how many were sent. */
export async function deliverNotifications(db: Db, config: NotifyConfig, log: (msg: string) => void, fetchFn: typeof fetch = fetch): Promise<number> {
  if (!config.notifyWebhookUrl) return 0;
  // Few at a time: even if each one times out, all are done before the two-minute lease ends.
  const due = (await db.query<{ id: string; event: string; payload: Payload; created_at: Date; attempts: number }>(
    `UPDATE notifications SET next_at = now() + interval '2 minutes', attempts = attempts + 1
      WHERE id IN (SELECT id FROM notifications WHERE sent_at IS NULL AND attempts < $1 AND next_at <= now()
                    ORDER BY created_at LIMIT 5 FOR UPDATE SKIP LOCKED)
      RETURNING id, event, payload, created_at, attempts`, [MAX_ATTEMPTS])).rows;
  let sent = 0;
  for (const n of due) {
    try {
      await post(config, { id: n.id, event: n.event, createdAt: n.created_at, payload: n.payload }, fetchFn);
      await db.query('UPDATE notifications SET sent_at = now(), error = NULL WHERE id = $1', [n.id]);
      sent++;
    } catch (err) {
      const message = reason(err);
      log(`notification ${n.id}: ${message}${n.attempts >= MAX_ATTEMPTS ? '; giving up' : ''}`);
      await db.query(
        `UPDATE notifications SET error = $2, next_at = now() + least(power(2, attempts) * 15, 3600) * interval '1 second' WHERE id = $1`, [n.id, message]);
    }
  }
  return sent;
}

/** One round: queue what is new, send what is due, forget what is old. */
export async function notify(db: Db, config: NotifyConfig, log: (msg: string) => void, fetchFn: typeof fetch = fetch): Promise<number> {
  await queueNotifications(db, config);
  const sent = await deliverNotifications(db, config, log, fetchFn);
  await db.query(`DELETE FROM notifications WHERE created_at < now() - interval '30 days'`);
  return sent;
}

/** Sends a test message at once. Returns why it failed, or null. */
export async function sendTest(config: NotifyConfig, actor: string, fetchFn: typeof fetch = fetch): Promise<string | null> {
  try {
    await post(config, {
      id: randomUUID(), event: 'test', createdAt: new Date(),
      payload: { text: `Test message from the visual regression server, sent by ${actor}`, ...(config.publicUrl ? { url: config.publicUrl } : {}) },
    }, fetchFn);
    return null;
  } catch (err) {
    return reason(err);
  }
}

/** For the admin page. The address is left out: for Slack and similar services, knowing it is enough to post there. */
export async function notificationStatus(db: Db, config: NotifyConfig) {
  const r = (await db.query<{ last_sent: Date | null; waiting: number; given_up: number; error: string | null }>(
    `SELECT max(sent_at) AS last_sent,
            count(*) FILTER (WHERE sent_at IS NULL AND attempts < $1)::int AS waiting,
            count(*) FILTER (WHERE sent_at IS NULL AND attempts >= $1)::int AS given_up,
            (array_agg(error ORDER BY created_at DESC) FILTER (WHERE sent_at IS NULL AND error IS NOT NULL))[1] AS error
       FROM notifications`, [MAX_ATTEMPTS])).rows[0];
  return { enabled: !!config.notifyWebhookUrl, runs: config.notifyRuns, format: config.notifyFormat, signed: !!config.notifyWebhookSecret, ...r };
}

/** Never repeats the address: it goes to the log and the admin page. */
function reason(err: unknown): string {
  const e = err as Error & { cause?: { code?: string } };
  if (e.name === 'TimeoutError') return `the receiver did not answer within ${REQUEST_TIMEOUT_MS / 1000} seconds`;
  if (e instanceof ReceiverError) return e.message;
  return `the receiver could not be reached${e.cause?.code ? ` (${e.cause.code})` : ''}`;
}
class ReceiverError extends Error {}

async function post(config: NotifyConfig, n: { id: string; event: string; createdAt: Date; payload: Payload }, fetchFn: typeof fetch): Promise<void> {
  const { payload } = n;
  const body = JSON.stringify(config.notifyFormat === 'slack'
    ? { text: [payload.text, payload.url].filter(Boolean).join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }
    : { id: n.id, event: n.event, createdAt: n.createdAt.toISOString(), ...payload });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const res = await fetchFn(config.notifyWebhookUrl!, {
    method: 'POST',
    // What the message says must not follow a redirect to another host.
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      'Content-Type': 'application/json', 'User-Agent': 'visual-regression', 'X-Visual-Event': n.event, 'X-Visual-Delivery': n.id,
      // The time is part of what is signed, so a receiver can refuse an old message that is sent again.
      ...(config.notifyWebhookSecret ? {
        'X-Visual-Timestamp': timestamp,
        'X-Visual-Signature': `sha256=${createHmac('sha256', config.notifyWebhookSecret).update(`${timestamp}.${body}`).digest('hex')}`,
      } : {}),
    },
    body,
  });
  await res.body?.cancel();
  if (!res.ok) throw new ReceiverError(`the receiver answered ${res.status}`);
}
