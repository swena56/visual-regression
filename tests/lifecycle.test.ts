// The life of a run item in the database: leases, recovery, limits, repeated requests and the log. No browser needed.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { config as baseConfig } from '../src/server/config.js';
import { saveDiagnosticFiles } from '../src/server/services/diagnostics.js';
import { claimItem, finalizeRunIfDone, recoverOrphans } from '../src/server/jobs/worker.js';
import { ProgressWriter } from '../src/server/jobs/progress.js';
import { withDefaults } from '../src/server/routes/schemas.js';
import { appendEvents } from '../src/server/services/events.js';
import { cancelRun, createRun, type RunRequest } from '../src/server/services/runs.js';
import { withTx } from '../src/server/db/index.js';
import { ITEM_STATUSES, TERMINAL_STATUSES, TRANSITIONS, canFollow, executionState } from '../src/shared/execution.js';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';

let t: TestDatabase;
beforeAll(async () => { t = await startTestDatabase(); });
afterAll(async () => { await t?.stop(); });
afterEach(async () => { await t.db.query('DELETE FROM runs'); });

let n = 0;
/** A project with this many scenarios, and what is needed to start a run of all of them. */
async function project(scenarios: number, extra: Record<string, unknown> = {}): Promise<RunRequest> {
  const settings = { environments: { test: { baseUrl: 'http://app.test' } }, ...extra };
  const projectId = (await t.db.query('INSERT INTO projects (name, settings) VALUES ($1, $2) RETURNING id', [`P${++n}`, settings])).rows[0].id;
  for (let i = 0; i < scenarios; i++) {
    await t.db.query(`INSERT INTO scenarios (project_id, name, script_path, viewports) VALUES ($1, $2, $3, '{desktop}')`, [projectId, `s${i}`, `p${n}-s${i}.mjs`]);
  }
  return { projectId, settings: withDefaults(settings), environment: 'test', priority: 0, requestedBy: 'test', browserKey: 'b' };
}
const start = async (r: RunRequest) => (await withTx(t.db, (tx) => createRun(tx, r))).id;
const item = async (id: string) => (await t.db.query('SELECT * FROM run_items WHERE id = $1', [id])).rows[0];
const statusOf = async (runId: string) => (await t.db.query('SELECT status FROM runs WHERE id = $1', [runId])).rows[0].status;
const silence = (id: string) => t.db.query(`UPDATE run_items SET heartbeat_at = now() - interval '5 minutes' WHERE id = $1`, [id]);
const recover = () => recoverOrphans({ db: t.db, config: baseConfig }, 60_000);

describe('states', () => {
  it('every stored combination is one of the ten states, and terminal ones lead nowhere', () => {
    expect(Object.keys(TRANSITIONS).sort()).toEqual(['cancelled', 'comparing', 'completed', 'executing', 'failed', 'finalizing', 'preparing', 'queued', 'stabilizing', 'timed_out']);
    for (const s of ITEM_STATUSES) expect(TRANSITIONS).toHaveProperty(executionState(s, null));
    for (const s of TERMINAL_STATUSES) expect(TRANSITIONS[executionState(s, null)]).toEqual([]);
    expect(canFollow('queued', 'completed')).toBe(false);
    expect(canFollow('executing', 'completed')).toBe(false);
  });

  it('a terminal status is final in the database, whoever asks', async () => {
    const runId = await start(await project(1));
    const it1 = (await claimItem(t.db, 'w'))!;
    for (const s of TERMINAL_STATUSES) {
      await t.db.query(`UPDATE run_items SET status = $2 WHERE id = $1`, [it1.id, s]).catch(() => undefined);
    }
    // The first one stuck.
    expect((await item(it1.id)).status).toBe('done');
    await expect(t.db.query(`UPDATE run_items SET status = 'queued' WHERE id = $1`, [it1.id])).rejects.toThrow(/already done, it cannot become queued/);
    await finalizeRunIfDone(t.db, runId);
    expect(await statusOf(runId)).toBe('completed');
  });
});

describe('claims', () => {
  it('gives each item to exactly one of many claimants', async () => {
    await start(await project(20));
    const got = (await Promise.all(Array.from({ length: 40 }, (_, i) => claimItem(t.db, `w${i}`)))).filter((x) => x !== null);
    expect(got).toHaveLength(20);
    expect(new Set(got.map((x) => x.id)).size).toBe(20);
    expect(new Set(got.map((x) => x.lease_id)).size).toBe(20);
  });

  it('never exceeds the limit of a project, and does not hold up other projects', async () => {
    const limited = await start(await project(6, { maxParallel: 2 }));
    const free = await start(await project(3));
    const got = (await Promise.all(Array.from({ length: 12 }, (_, i) => claimItem(t.db, `w${i}`)))).filter((x) => x !== null);
    expect(got.filter((x) => x.run_id === limited)).toHaveLength(2);
    expect(got.filter((x) => x.run_id === free)).toHaveLength(3);
    await t.db.query(`UPDATE run_items SET status = 'done' WHERE id = $1`, [got.find((x) => x.run_id === limited)!.id]);
    expect((await claimItem(t.db, 'next'))?.run_id).toBe(limited);
    expect(await claimItem(t.db, 'next')).toBeNull();
  });

  it('waits before a retry', async () => {
    await start(await project(1));
    const a = (await claimItem(t.db, 'w'))!;
    await t.db.query(`UPDATE run_items SET status = 'queued', available_at = now() + interval '1 second' WHERE id = $1`, [a.id]);
    expect(await claimItem(t.db, 'w')).toBeNull();
    await new Promise((r) => setTimeout(r, 1100));
    expect(await claimItem(t.db, 'w')).toMatchObject({ id: a.id, attempts: 2 });
  });

  it('a claim that was lost can write nothing, even when the same worker claimed the item again', async () => {
    const runId = await start(await project(1));
    const old = (await claimItem(t.db, 'same-worker'))!;
    await silence(old.id);
    expect(await recover()).toBe(1);
    const now = (await claimItem(t.db, 'same-worker'))!;
    expect(now.id).toBe(old.id);
    expect(now.lease_id).not.toBe(old.lease_id);

    const late = new ProgressWriter(t.db, old, () => undefined);
    late.event('step', 'written by the lost claim');
    late.phase('executing');
    await late.stop();
    const store = { put: async () => ({ sha256: 'f'.repeat(64) }) } as never;
    await saveDiagnosticFiles({ db: t.db, store }, old, [{ kind: 'step', name: 'late', bytes: Buffer.from('x') }], 14);

    expect(await item(old.id)).toMatchObject({ status: 'running', phase: 'preparing', current_step: null, lease_id: now.lease_id });
    expect((await t.db.query('SELECT count(*)::int AS n FROM run_artifacts')).rows[0].n).toBe(0);
    expect((await t.db.query(`SELECT 1 FROM run_events WHERE run_id = $1 AND text LIKE 'written by%'`, [runId])).rowCount).toBe(0);
  });
});

describe('workers that disappear', () => {
  it('are replaced until the attempts are used up, then the item fails and says so', async () => {
    const runId = await start(await project(1));
    for (let i = 1; i < baseConfig.maxItemAttempts; i++) {
      const c = (await claimItem(t.db, `w${i}`))!;
      await silence(c.id);
      await recover();
      expect((await item(c.id)).status).toBe('queued');
    }
    const last = (await claimItem(t.db, 'last'))!;
    await silence(last.id);
    await recover();
    expect(await item(last.id)).toMatchObject({ status: 'infra_failure', error: expect.stringContaining('heartbeat lost'), lease_id: null });
    expect(await statusOf(runId)).toBe('completed');
    const log = (await t.db.query('SELECT kind, text FROM run_events WHERE run_id = $1 ORDER BY seq', [runId])).rows;
    expect(log.filter((l) => l.kind === 'retry')).toHaveLength(baseConfig.maxItemAttempts - 1);
    expect(log.at(-1)).toEqual({ kind: 'state', text: 'completed' });
  });

  it('several servers recovering at once count an attempt once', async () => {
    await start(await project(1));
    const c = (await claimItem(t.db, 'w'))!;
    await silence(c.id);
    const counts = await Promise.all([recover(), recover(), recover(), recover()]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await item(c.id)).toMatchObject({ status: 'queued', attempts: 1 });
  });

  it('in a run that was cancelled end as cancelled, not as failed', async () => {
    const runId = await start(await project(2));
    const c = (await claimItem(t.db, 'w'))!;
    await withTx(t.db, (tx) => cancelRun(tx, runId, 'someone'));
    await silence(c.id);
    await recover();
    expect((await t.db.query('SELECT DISTINCT status FROM run_items WHERE run_id = $1', [runId])).rows).toEqual([{ status: 'cancelled' }]);
    expect(await statusOf(runId)).toBe('cancelled');
    expect(await claimItem(t.db, 'w')).toBeNull();
  });
});

describe('the same request sent more than once', () => {
  it('starts one run, however many arrive at the same moment', async () => {
    const r = { ...(await project(2)), idempotencyKey: 'key-0123456789' };
    const all = await Promise.all(Array.from({ length: 6 }, () => withTx(t.db, (tx) => createRun(tx, r))));
    expect(new Set(all.map((x) => x.id)).size).toBe(1);
    expect(all.filter((x) => !x.existing)).toHaveLength(1);
    expect(all.every((x) => x.items === 2)).toBe(true);
    expect((await t.db.query('SELECT count(*)::int AS n FROM run_items')).rows[0].n).toBe(2);
    await expect(start({ ...r, tags: undefined, viewports: ['mobile'] })).rejects.toThrow(/used for a different run/);
    // Another project may use the same key.
    expect(await start({ ...(await project(1)), idempotencyKey: r.idempotencyKey })).not.toBe(all[0].id);
  });
});

describe('the log of a run', () => {
  it('has no gaps and no double numbers with many writers, and a reader never misses a line', async () => {
    const runId = await start(await project(1));
    let last = 0, writing = true;
    const seen: number[] = [];
    const reader = (async () => {
      while (writing || (await t.db.query('SELECT 1 FROM run_events WHERE run_id = $1 AND seq > $2', [runId, last])).rowCount) {
        for (const { seq } of (await t.db.query<{ seq: number }>('SELECT seq FROM run_events WHERE run_id = $1 AND seq > $2 ORDER BY seq', [runId, last])).rows) { seen.push(seq); last = seq; }
      }
    })();
    await Promise.all(Array.from({ length: 8 }, async (_, w) => {
      for (let i = 0; i < 10; i++) await appendEvents(t.db, runId, { worker: `w${w}` }, [{ kind: 'log', text: 'a' }, { kind: 'log', text: 'b' }]);
    }));
    writing = false;
    await reader;
    expect(seen).toEqual(Array.from({ length: 161 }, (_, i) => i + 1));
  });
});
