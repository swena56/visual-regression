import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insights } from '../src/server/services/insights.js';
import { artifact, seedRun } from './helpers/fixtures.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

let t: TestDatabase;
beforeAll(async () => { t = await startTestDatabase(); });
afterAll(async () => { await t?.stop(); });

/** One finished run with one capture, `minutes` ago. */
async function record(s: { projectId: string; scenarioId: string }, def: string, minutes: number, c: Record<string, unknown>) {
  const at = new Date(Date.now() - minutes * 60_000);
  const run = (await t.db.query(
    `INSERT INTO runs (project_id, environment, base_url, status, created_at, finished_at) VALUES ($1, 'test', 'http://x', 'completed', $2, $2) RETURNING id`,
    [s.projectId, at])).rows[0].id;
  const item = (await t.db.query(
    `INSERT INTO run_items (run_id, scenario_id, viewport, browser_key, status, started_at, finished_at)
     VALUES ($1, $2, 'desktop', 'b', 'done', now() - interval '10 seconds', now()) RETURNING id`, [run, s.scenarioId])).rows[0].id;
  const row: Record<string, unknown> = {
    run_id: run, run_item_id: item, capture_definition_id: def, viewport: 'desktop', browser_key: 'b', status: 'passed',
    stability: { attempts: 1, scriptRevision: 's1' }, created_at: at, ...c,
  };
  const keys = Object.keys(row);
  await t.db.query(`INSERT INTO captures (${keys.join(', ')}) VALUES (${keys.map((_k, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
}

describe('insights', () => {
  it('tells a flaky checkpoint from a real change, and measures decisions, components and coverage', async () => {
    const s = await seedRun(t.db, { checkpoints: ['flaky', 'real', 'clock'] });
    const [ref, ref2] = [await artifact(t.db, 'a'), await artifact(t.db, 'b')];
    const change = { status: 'visual_change', reference_sha256: ref, component: 'header.site', severity: 'high' };
    // Passed, changed, passed against one reference: it came and went.
    await record(s, s.defs.flaky, 300, { reference_sha256: ref });
    await record(s, s.defs.flaky, 200, change);
    await record(s, s.defs.flaky, 100, { reference_sha256: ref });
    // Passed again only because the change was approved.
    await record(s, s.defs.real, 300, { reference_sha256: ref });
    await record(s, s.defs.real, 200, { ...change, severity: 'medium', review_status: 'promoted', reviewed_at: new Date(Date.now() - 170 * 60_000) });
    await record(s, s.defs.real, 100, { reference_sha256: ref2 });
    await record(s, s.defs.clock, 100, { status: 'unstable', stability: { attempts: 3, elements: [{ element: 'span.clock', selector: 'span.clock' }] } });
    await t.db.query(
      `INSERT INTO reference_heads (capture_definition_id, viewport, browser_key, current_revision, current_sha256) VALUES ($1, 'desktop', 'b', 1, $2)`, [s.defs.real, ref2]);

    // Ran, but failed before its first capture.
    const other = (await t.db.query(`INSERT INTO scenarios (project_id, name, script_path, viewports) VALUES ($1, 'fails', 'fails.mjs', '{desktop}') RETURNING id`, [s.projectId])).rows[0].id;
    await t.db.query(`INSERT INTO run_items (run_id, scenario_id, viewport, browser_key, status, started_at) SELECT id, $2, 'desktop', 'b', 'script_failure', now() FROM runs WHERE project_id = $1 LIMIT 1`, [s.projectId, other]);

    const r = await insights(t.db, s.projectId, 30);
    expect(r.flaky.map((f) => [f.key, f.unstable, f.cameAndWent, f.element])).toEqual([['clock', 1, 0, 'span.clock'], ['flaky', 0, 1, null]]);
    expect(r.components).toEqual([{ component: 'header.site', changes: 2, checkpoints: 2, high: 1, promoted: 1, rejected: 0, pending: 1 }]);
    expect(r.review.decided).toBe(1);
    expect(r.review.median! / 60).toBeCloseTo(30, 0);
    // The flaky change has been replaced by a pass, so only the unstable page waits.
    expect(r.review.waiting).toBe(1);
    expect(r.coverage).toEqual({ scenarios: 2, scenariosRun: 2, checkpoints: 3, withReference: 1, ignoredAreas: 0 });
    expect(r.weeks.reduce((n, w) => n + w.captures, 0)).toBe(7);
    expect(r.weeks[0].p50).toBeCloseTo(10, 0);
  });

  it('reports what was not measured as unknown, not as zero, and leaves out older runs', async () => {
    const s = await seedRun(t.db);
    await record(s, s.defs.checkout, 60 * 24 * 40, { status: 'visual_change' });
    const r = await insights(t.db, s.projectId, 30);
    expect(r.review).toEqual({ decided: 0, median: null, p90: null, waiting: 0, oldestWaiting: null });
    expect(r.weeks).toMatchObject([{ captures: 0, p50: null, toDecision: null }]);
    expect((await insights(t.db, s.projectId, 60)).review.waiting).toBe(1);
  });
});
