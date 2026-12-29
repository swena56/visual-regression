import type { FastifyRequest } from 'fastify';
import type { Db } from '../db/index.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** The projects this caller is limited to; null for all. Routes that list things filter by it. */
    projects: string[] | null;
  }
}

/** Finds the projects behind the ids in a request. One that does not exist gives fewer projects than ids. */
const BY_ID: [prefix: string, sql: string][] = [
  ['/api/projects/:id', 'SELECT id AS project FROM projects WHERE id = ANY($1::uuid[])'],
  ['/api/runs/:id', 'SELECT project_id AS project FROM runs WHERE id = ANY($1::uuid[])'],
  ['/api/run-items/:id', 'SELECT r.project_id AS project FROM run_items i JOIN runs r ON r.id = i.run_id WHERE i.id = ANY($1::uuid[])'],
  ['/api/run-artifacts/:id', 'SELECT r.project_id AS project FROM run_artifacts a JOIN run_items i ON i.id = a.item_id JOIN runs r ON r.id = i.run_id WHERE a.id = ANY($1::uuid[])'],
  ['/api/scenarios/:id', 'SELECT project_id AS project FROM scenarios WHERE id = ANY($1::uuid[])'],
  ['/api/schedules/:id', 'SELECT project_id AS project FROM schedules WHERE id = ANY($1::uuid[])'],
  ['/api/ignored-areas/:id', 'SELECT s.project_id AS project FROM ignored_areas a JOIN capture_definitions d ON d.id = a.capture_definition_id JOIN scenarios s ON s.id = d.scenario_id WHERE a.id = ANY($1::uuid[])'],
];
const CAPTURES = 'SELECT r.project_id AS project FROM captures c JOIN runs r ON r.id = c.run_id WHERE c.id = ANY($1::uuid[])';
const HEADS = 'SELECT s.project_id AS project FROM reference_heads h JOIN capture_definitions d ON d.id = h.capture_definition_id JOIN scenarios s ON s.id = d.scenario_id WHERE h.id = ANY($1::uuid[])';

/** These answer with the caller's projects only (they filter by `req.projects`), or with nothing that belongs to a project. */
const FILTERED = new Set(['GET /api/projects', 'GET /api/runs', 'GET /api/captures', 'GET /api/references', 'GET /api/references/coverage',
  'GET /api/dashboard', 'GET /api/monitor', 'GET /api/ai', 'GET /api/editor/types', 'GET /api/ci', 'GET /api/ci/runner', 'GET /api/ci/certificate']);

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const idsOf = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * Whether a caller limited to some projects may make this request. `unknown`: the route has no rule here, so it is refused.
 * A route added later is therefore closed to such callers until someone decides where it belongs.
 */
export async function scopeAllows(db: Db, req: FastifyRequest): Promise<'yes' | 'no' | 'unknown'> {
  const allowed = req.projects!;
  const url = req.routeOptions.url ?? '';
  if (FILTERED.has(`${req.method === 'HEAD' ? 'GET' : req.method} ${url}`)) return 'yes';
  const body = (req.body ?? {}) as Record<string, unknown>;
  const params = req.params as Record<string, string>;

  if (url.startsWith('/api/artifacts/:sha256')) {
    // The same image can belong to several projects; one that the caller may see is enough.
    const seen = await db.query(
      `SELECT 1 FROM captures c JOIN runs r ON r.id = c.run_id WHERE r.project_id = ANY($2::uuid[]) AND $1 IN (c.current_sha256, c.reference_sha256, c.diff_sha256)
       UNION ALL SELECT 1 FROM run_items i JOIN runs r ON r.id = i.run_id WHERE r.project_id = ANY($2::uuid[]) AND i.failure_sha256 = $1
       UNION ALL SELECT 1 FROM run_artifacts a JOIN run_items i ON i.id = a.item_id JOIN runs r ON r.id = i.run_id WHERE r.project_id = ANY($2::uuid[]) AND a.sha256 = $1
       UNION ALL SELECT 1 FROM reference_revisions v JOIN reference_heads h ON h.id = v.head_id JOIN capture_definitions d ON d.id = h.capture_definition_id
         JOIN scenarios s ON s.id = d.scenario_id WHERE s.project_id = ANY($2::uuid[]) AND v.sha256 = $1 LIMIT 1`, [params.sha256, allowed]);
    return seen.rowCount ? 'yes' : 'no';
  }

  let sql: string | undefined;
  let ids: string[] = [];
  if (url === '/api/captures/review' || url === '/api/promotions/preview') { sql = CAPTURES; ids = idsOf(body.captureIds); }
  else if (url === '/api/promotions') { sql = CAPTURES; ids = Array.isArray(body.items) ? idsOf(body.items.map((i: { captureId?: unknown } | null) => i?.captureId)) : []; }
  else if (url === '/api/references/retirement') {
    if (typeof body.runId === 'string' && !(await owned(db, BY_ID[1][1], [body.runId], allowed))) return 'no';
    sql = HEADS; ids = idsOf(body.headIds);
  } else if (url === '/api/captures/:id' || url.startsWith('/api/captures/:id/')) { sql = CAPTURES; ids = [params.id]; }
  else if (url.startsWith('/api/references/:headId/')) { sql = HEADS; ids = [params.headId]; }
  else {
    sql = BY_ID.find(([prefix]) => url === prefix || url.startsWith(`${prefix}/`))?.[1];
    ids = [params.id];
  }
  if (!sql) return 'unknown';
  return (await owned(db, sql, ids, allowed)) ? 'yes' : 'no';
}

async function owned(db: Db, sql: string, ids: string[], allowed: string[]): Promise<boolean> {
  const wanted = [...new Set(ids)];
  if (!wanted.length || !wanted.every((id) => UUID.test(id))) return false;
  const rows = (await db.query<{ project: string }>(sql, [wanted])).rows;
  return rows.length === wanted.length && rows.every((r) => allowed.includes(r.project));
}
