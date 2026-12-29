import type { ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { executionState, type RunEvent } from '../../shared/execution.js';
import type { TraceEvent, NetworkEntry } from '../../shared/explanation.js';
import type { Db } from '../db/index.js';
import { itemDiagnostics } from '../services/itemDiagnostics.js';
import { ITEM_NAME } from '../services/runs.js';
import type { ArtifactStore } from '../storage/artifacts.js';

const uuid = z.string().uuid();
const idOf = (req: { params: unknown }) => uuid.parse((req.params as { id: string }).id);
const notFound = (): never => { throw Object.assign(new Error('not found'), { statusCode: 404 }); };

const POLL_MS = 700;
const KEEPALIVE_MS = 15_000;
/** Then the browser connects again by itself, which also checks once more whether it still may. */
const STREAM_MS = 10 * 60_000;
const MAX_STREAMS = 200;

/** Live view of the queue, the workers and a run; and everything known about one scenario run. */
export function registerMonitorRoutes(app: FastifyInstance, { db, store }: { db: Db; store: ArtifactStore }): void {
  app.get('/api/monitor', async (req) => {
    const only = req.projects;
    const [workers, queue, running] = await Promise.all([
      db.query(
        `SELECT w.id, w.host, w.slots, w.sandbox, w.problem, w.started_at, w.heartbeat_at, (w.stopped_at IS NULL AND w.heartbeat_at > now() - interval '30 seconds') AS alive,
                (SELECT count(*)::int FROM run_items i WHERE i.status = 'running' AND i.worker_id LIKE w.id || '-%') AS busy
           FROM workers w WHERE (w.stopped_at IS NULL AND w.heartbeat_at > now() - interval '1 day') OR (w.problem IS NOT NULL AND w.heartbeat_at > now() - interval '5 minutes') ORDER BY w.started_at`),
      db.query(
        `SELECT count(*)::int AS waiting, count(*) FILTER (WHERE i.available_at > now())::int AS delayed, extract(epoch FROM now() - min(i.created_at))::float8 AS "oldestSeconds"
           FROM run_items i JOIN runs r ON r.id = i.run_id WHERE i.status = 'queued' AND ($1::uuid[] IS NULL OR r.project_id = ANY($1))`, [only]),
      db.query(
        `SELECT i.id, i.run_id, i.status, i.phase, i.current_step, i.attempts, i.viewport, i.row_key, i.started_at, i.worker_id, i.retry, s.name AS scenario_name, p.name AS project_name,
                extract(epoch FROM now() - i.started_at)::float8 AS seconds
           FROM run_items i JOIN runs r ON r.id = i.run_id JOIN scenarios s ON s.id = i.scenario_id JOIN projects p ON p.id = r.project_id
          WHERE i.status = 'running' AND ($1::uuid[] IS NULL OR p.id = ANY($1)) ORDER BY i.started_at`, [only]),
    ]);
    return { workers: workers.rows, queue: queue.rows[0], running: running.rows.map((i) => ({ ...i, state: executionState(i.status, i.phase) })) };
  });

  const eventsAfter = async (runId: string, after: number, limit = 500) => (await db.query<RunEvent>(
    'SELECT seq, item_id, at, kind, text, attempt, worker FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq LIMIT $3', [runId, after, limit])).rows;

  app.get('/api/runs/:id/events', async (req) => {
    const q = z.object({ after: z.coerce.number().int().min(0).default(0), limit: z.coerce.number().int().min(1).max(2000).default(500) }).parse(req.query);
    return eventsAfter(idOf(req), q.after, q.limit);
  });

  const streams = new Set<ServerResponse>();
  // Open streams would otherwise keep a stopping server waiting.
  app.addHook('preClose', async () => { for (const s of streams) s.end(); });

  /**
   * The same lines as they come, as server-sent events. Each has its number as id, so after an interruption the browser asks
   * for what it missed (Last-Event-ID) and gets exactly that. `run` says where every scenario stands. The run does not
   * depend on anybody listening.
   */
  app.get('/api/runs/:id/stream', async (req, reply) => {
    const runId = idOf(req);
    if (!(await db.query('SELECT 1 FROM runs WHERE id = $1', [runId])).rowCount) return notFound();
    if (streams.size >= MAX_STREAMS) return reply.code(503).send({ error: 'busy', message: 'too many people are watching; the page asks again every few seconds instead' });
    const from = Number(req.headers['last-event-id'] ?? (req.query as { after?: string }).after ?? 0);
    let last = Number.isInteger(from) && from >= 0 ? from : 0;
    reply.hijack();
    const res = reply.raw;
    streams.add(res);
    let open = true;
    const gone = () => { open = false; streams.delete(res); };
    res.on('close', gone);
    res.on('error', gone);
    // x-accel-buffering: nginx would otherwise hold the lines back.
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-content-type-options': 'nosniff' });
    res.write('retry: 2000\n\n');
    const started = Date.now();
    let wrote = Date.now();
    let shown = '';
    while (open && Date.now() - started < STREAM_MS) {
      try {
        // The state first: when it says "finished", every line written before that is in the query after it.
        const run = (await db.query<{ status: string; items: unknown }>(
          `SELECT r.status, (SELECT json_agg(json_build_object('id', i.id, 'status', i.status, 'phase', i.phase, 'step', i.current_step, 'attempts', i.attempts) ORDER BY i.id)
                               FROM run_items i WHERE i.run_id = r.id) AS items FROM runs r WHERE r.id = $1`, [runId])).rows[0];
        const lines = await eventsAfter(runId, last);
        for (const l of lines) { res.write(`id: ${l.seq}\nevent: line\ndata: ${JSON.stringify(l)}\n\n`); last = l.seq; }
        const state = JSON.stringify(run ?? null);
        if (state !== shown) { res.write(`event: run\ndata: ${state}\n\n`); shown = state; }
        if (lines.length || state !== shown) wrote = Date.now();
        if (!run || ((run.status === 'completed' || run.status === 'cancelled') && lines.length < 500)) { res.write('event: end\ndata: {}\n\n'); break; }
      } catch {
        // The database is away for a moment. The browser connects again and goes on where it was.
        break;
      }
      if (Date.now() - wrote > KEEPALIVE_MS) { res.write(': still here\n\n'); wrote = Date.now(); }
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    gone();
    res.end();
  });

  app.get('/api/run-items/:id/diagnostics', async (req) => (await itemDiagnostics(db, idOf(req))) ?? notFound());

  /** The timeline and the requests in the trace format that Perfetto and chrome://tracing open. */
  app.get('/api/run-items/:id/trace', async (req, reply) => {
    const id = idOf(req);
    const row = (await db.query<{ diagnostics: { events?: TraceEvent[]; network?: NetworkEntry[] }; name: string }>(
      `SELECT i.diagnostics, ${ITEM_NAME} AS name FROM run_items i JOIN scenarios s ON s.id = i.scenario_id WHERE i.id = $1`, [id])).rows[0];
    if (!row) return notFound();
    const events = row.diagnostics.events ?? [];
    const steps = events.filter((e) => e.kind === 'step');
    const end = Math.max(0, ...events.map((e) => e.at));
    const us = (ms: number) => Math.max(0, ms) * 1000;
    const traceEvents = [
      ...['Steps', 'Page', 'Network'].map((name, i) => ({ name: 'thread_name', ph: 'M', pid: 1, tid: i + 1, args: { name } })),
      ...steps.map((s, i) => ({ name: s.text, cat: 'step', ph: 'X', pid: 1, tid: 1, ts: us(s.at), dur: us((steps[i + 1]?.at ?? end) - s.at) })),
      ...events.filter((e) => e.kind !== 'step' && e.kind !== 'request').map((e) => ({ name: `${e.kind}: ${e.text}`, cat: e.kind, ph: 'i', s: 't', pid: 1, tid: 2, ts: us(e.at) })),
      ...(row.diagnostics.network ?? []).map((n, i) => ({ name: `${n.method} ${n.url}`, cat: n.type, ph: 'X', pid: 1, tid: 100 + (i % 20), ts: us(n.at), dur: us(n.ms ?? 0), args: { status: n.status, error: n.error } })),
    ];
    reply.header('content-disposition', `attachment; filename="trace-${id}.json"`);
    return { displayTimeUnit: 'ms', otherData: { scenario: row.name }, traceEvents };
  });

  // HTML of a tested page. Always a download in plain text: opened as a page it would run on this server's address.
  app.get('/api/run-artifacts/:id', async (req, reply) => {
    const row = (await db.query<{ sha256: string; kind: string }>('SELECT sha256, kind FROM run_artifacts WHERE id = $1', [idOf(req)])).rows[0];
    if (!row || row.kind !== 'dom') return notFound();
    reply.header('content-disposition', 'attachment; filename="page.html.txt"');
    return reply.type('text/plain; charset=utf-8').send(await store.read(row.sha256));
  });
}
