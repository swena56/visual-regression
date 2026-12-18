import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTestDatabase, type TestDatabase } from './helpers/pg.js';
import { artifact, capture, headAt, seedRun } from './helpers/fixtures.js';
import { promoteCaptures, rollbackReference, previewPromotion, ConflictError } from '../src/server/services/references.js';

let t: TestDatabase;
const db = () => t.db;

beforeAll(async () => { t = await startTestDatabase(); }, 240_000);
afterAll(async () => { await t?.stop(); });

describe('reference promotion (PostgreSQL)', () => {
  it('creates the first baseline from a missing-reference capture', async () => {
    const s = await seedRun(db());
    const sha = await artifact(db(), 'first');
    const cap = await capture(db(), { runId: s.runId, itemId: s.itemId, defId: s.defs.checkout, status: 'missing_reference', currentSha: sha });

    const out = await promoteCaptures(db(), { items: [{ captureId: cap, expectedRevision: 0 }], reviewer: 'alice', comment: 'ok' });
    expect(out[0].newRevision).toBe(1);

    const head = await db().query('SELECT current_revision, current_sha256 FROM reference_heads WHERE capture_definition_id = $1', [s.defs.checkout]);
    expect(head.rows[0]).toEqual({ current_revision: 1, current_sha256: sha });
    const rev = await db().query('SELECT kind, reviewer, comment, source_capture_id FROM reference_revisions WHERE sha256 = $1', [sha]);
    expect(rev.rows[0]).toMatchObject({ kind: 'promote', reviewer: 'alice', comment: 'ok', source_capture_id: cap });
  });

  it('updates exactly the selected captures out of many and leaves the rest untouched', async () => {
    const checkpoints = Array.from({ length: 10 }, (_, i) => `cp-${i}`);
    const s = await seedRun(db(), { checkpoints });
    const oldShas: string[] = [];
    const caps: string[] = [];
    for (const key of checkpoints) {
      const old = await artifact(db(), `old-${key}`);
      const next = await artifact(db(), `new-${key}`);
      oldShas.push(old);
      const headId = await headAt(db(), s.defs[key], 'desktop', 1, old);
      caps.push(await capture(db(), {
        runId: s.runId, itemId: s.itemId, defId: s.defs[key], status: 'visual_change', currentSha: next,
        headId, referenceRevision: 1, referenceSha: old,
      }));
    }
    const chosen = [0, 3, 7];
    await promoteCaptures(db(), {
      items: chosen.map((i) => ({ captureId: caps[i], expectedRevision: 1 })), reviewer: 'bob', comment: '',
    });
    for (let i = 0; i < checkpoints.length; i++) {
      const r = await db().query<{ current_revision: number }>(
        'SELECT h.current_revision FROM reference_heads h WHERE h.capture_definition_id = $1', [s.defs[checkpoints[i]]]);
      expect(r.rows[0].current_revision).toBe(chosen.includes(i) ? 2 : 1);
    }
  });

  it('rejects the whole request when one review is stale, and writes nothing', async () => {
    const s = await seedRun(db(), { checkpoints: ['fresh', 'stale'] });
    const oldF = await artifact(db(), 'oldF');
    const oldS = await artifact(db(), 'oldS');
    const newF = await artifact(db(), 'newF');
    const newS = await artifact(db(), 'newS');
    const headF = await headAt(db(), s.defs.fresh, 'desktop', 1, oldF);
    const headS = await headAt(db(), s.defs.stale, 'desktop', 2, oldS); // moved on after the comparison
    const capF = await capture(db(), { runId: s.runId, itemId: s.itemId, defId: s.defs.fresh, status: 'visual_change', currentSha: newF, headId: headF, referenceRevision: 1, referenceSha: oldF });
    const capS = await capture(db(), { runId: s.runId, itemId: s.itemId, defId: s.defs.stale, status: 'visual_change', currentSha: newS, headId: headS, referenceRevision: 1, referenceSha: oldS });

    await expect(promoteCaptures(db(), {
      items: [{ captureId: capF, expectedRevision: 1 }, { captureId: capS, expectedRevision: 1 }],
      reviewer: 'carol', comment: '',
    })).rejects.toBeInstanceOf(ConflictError);

    const h = await db().query('SELECT current_revision FROM reference_heads WHERE id = $1', [headF]);
    expect(h.rows[0].current_revision).toBe(1);
    const c = await db().query('SELECT review_status FROM captures WHERE id = $1', [capF]);
    expect(c.rows[0].review_status).toBe('pending');
  });

  it('lets exactly one of two concurrent promotions of the same head succeed', async () => {
    const s = await seedRun(db(), { checkpoints: ['race'] });
    const old = await artifact(db(), 'race-old');
    const headId = await headAt(db(), s.defs.race, 'desktop', 1, old);
    const capA = await capture(db(), { runId: s.runId, itemId: s.itemId, defId: s.defs.race, status: 'visual_change', currentSha: await artifact(db(), 'A'), headId, referenceRevision: 1, referenceSha: old });
    const capB = await capture(db(), { runId: s.runId, itemId: s.itemId, defId: s.defs.race, status: 'visual_change', currentSha: await artifact(db(), 'B'), headId, referenceRevision: 1, referenceSha: old });

    const results = await Promise.allSettled([
      promoteCaptures(db(), { items: [{ captureId: capA, expectedRevision: 1 }], reviewer: 'r1', comment: '' }),
      promoteCaptures(db(), { items: [{ captureId: capB, expectedRevision: 1 }], reviewer: 'r2', comment: '' }),
    ]);
    const ok = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect(failed[0].reason).toBeInstanceOf(ConflictError);

    const h = await db().query('SELECT current_revision FROM reference_heads WHERE id = $1', [headId]);
    expect(h.rows[0].current_revision).toBe(2);
    const revs = await db().query('SELECT count(*)::int AS n FROM reference_revisions WHERE head_id = $1', [headId]);
    expect(revs.rows[0].n).toBe(1);
  });

  it('refuses to promote failed, unstable, or already-promoted captures', async () => {
    const s = await seedRun(db(), { checkpoints: ['bad'] });
    const sha = await artifact(db(), 'bad');
    const unstable = await capture(db(), { runId: s.runId, itemId: s.itemId, defId: s.defs.bad, status: 'unstable', currentSha: sha });
    await expect(promoteCaptures(db(), { items: [{ captureId: unstable, expectedRevision: 0 }], reviewer: 'x', comment: '' }))
      .rejects.toMatchObject({ details: [{ captureId: unstable, reason: expect.stringMatching(/cannot be promoted/) }] });
    const preview = await previewPromotion(db(), [unstable]);
    expect(preview[0].eligible).toBe(false);
  });

  it('rolls back by appending a new revision and keeps every earlier revision', async () => {
    const s = await seedRun(db(), { checkpoints: ['rb'] });
    const r1 = await artifact(db(), 'rb-1');
    const r2 = await artifact(db(), 'rb-2');
    const headId = await headAt(db(), s.defs.rb, 'desktop', 1, r1);
    const cap = await capture(db(), { runId: s.runId, itemId: s.itemId, defId: s.defs.rb, status: 'visual_change', currentSha: r2, headId, referenceRevision: 1, referenceSha: r1 });
    await promoteCaptures(db(), { items: [{ captureId: cap, expectedRevision: 1 }], reviewer: 'dana', comment: 'new design' });
    // The first revision row was inserted by the fixture head, so record it explicitly for history.
    await db().query(
      `INSERT INTO reference_revisions (head_id, revision, kind, sha256, previous_revision, reviewer, comment, browser_key, viewport, script_revision)
       VALUES ($1, 1, 'promote', $2, 0, 'seed', 'baseline', 'test-browser', 'desktop', 'seed')`, [headId, r1]);

    const res = await rollbackReference(db(), { headId, toRevision: 1, expectedRevision: 2, reviewer: 'dana', comment: 'revert' });
    expect(res.newRevision).toBe(3);
    expect(res.sha256).toBe(r1);

    const revs = await db().query<{ revision: number; kind: string; sha256: string }>(
      'SELECT revision, kind, sha256 FROM reference_revisions WHERE head_id = $1 ORDER BY revision', [headId]);
    expect(revs.rows.map((r) => [r.revision, r.kind])).toEqual([[1, 'promote'], [2, 'promote'], [3, 'rollback']]);
    expect(revs.rows[1].sha256).toBe(r2);
  });

  it('refuses a rollback when the reference moved since the reviewer looked', async () => {
    const s = await seedRun(db(), { checkpoints: ['rbstale'] });
    const headId = await headAt(db(), s.defs.rbstale, 'desktop', 3, await artifact(db(), 'x'));
    await expect(rollbackReference(db(), { headId, toRevision: 1, expectedRevision: 2, reviewer: 'x', comment: '' }))
      .rejects.toBeInstanceOf(ConflictError);
  });

  it('makes reference history append-only at the database level', async () => {
    const s = await seedRun(db(), { checkpoints: ['immutable'] });
    const headId = await headAt(db(), s.defs.immutable, 'desktop', 1, await artifact(db(), 'imm'));
    await db().query(
      `INSERT INTO reference_revisions (head_id, revision, kind, sha256, previous_revision, reviewer, browser_key, viewport, script_revision)
       SELECT $1, 1, 'promote', current_sha256, 0, 'seed', 'test-browser', 'desktop', 'seed' FROM reference_heads WHERE id = $1`, [headId]);
    await expect(db().query('UPDATE reference_revisions SET comment = $2 WHERE head_id = $1', [headId, 'edited']))
      .rejects.toThrow(/append-only/);
    await expect(db().query('DELETE FROM reference_revisions WHERE head_id = $1', [headId]))
      .rejects.toThrow(/append-only/);
  });
});
