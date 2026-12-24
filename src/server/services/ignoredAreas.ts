import { withTx, type Db } from '../db/index.js';
import { audit, ValidationError } from './references.js';

export interface Area { x: number; y: number; width: number; height: number }
export interface IgnoredArea extends Area { id: string; reason: string; created_by: string; created_at: Date }

/** More than this share of a screenshot cannot be ignored: a checkpoint must not end up passing without checking much. */
const MAX_SHARE = 0.5;
const MAX_AREAS = 30;

/** What the next run leaves out of the comparison for this checkpoint and screen size. */
export async function areasOf(db: Pick<Db, 'query'>, captureDefinitionId: string, viewport: string): Promise<IgnoredArea[]> {
  return (await db.query<IgnoredArea>(
    `SELECT id, x, y, width, height, reason, created_by, created_at FROM ignored_areas
      WHERE capture_definition_id = $1 AND viewport = $2 ORDER BY created_at, id`, [captureDefinitionId, viewport])).rows;
}

/** The areas for the checkpoint of a capture, or null when there is no such capture. */
export async function areasForCapture(db: Db, captureId: string): Promise<IgnoredArea[] | null> {
  const c = (await db.query<{ def: string; viewport: string }>('SELECT capture_definition_id AS def, viewport FROM captures WHERE id = $1', [captureId])).rows[0];
  return c ? areasOf(db, c.def, c.viewport) : null;
}

/** Ignores an area drawn on a capture, from the next run on. Results that exist already do not change. */
export async function addIgnoredArea(db: Db, captureId: string, area: Area & { reason: string }, actor: string): Promise<IgnoredArea[] | null> {
  return withTx(db, async (tx) => {
    // The checkpoint is locked, so two people adding areas at once cannot pass the limit together.
    const c = (await tx.query<{ def: string; viewport: string; width: number | null; height: number | null }>(
      `SELECT d.id AS def, c.viewport, c.width, c.height FROM captures c JOIN capture_definitions d ON d.id = c.capture_definition_id
        WHERE c.id = $1 FOR UPDATE OF d`, [captureId])).rows[0];
    if (!c) return null;
    if (!c.width || !c.height) throw new ValidationError('this capture has no screenshot to mark');
    if (area.x + area.width > c.width || area.y + area.height > c.height) throw new ValidationError(`the area does not fit in the screenshot, which is ${c.width}×${c.height}`);
    const existing = await areasOf(tx, c.def, c.viewport);
    if (existing.length >= MAX_AREAS) throw new ValidationError(`at most ${MAX_AREAS} areas can be ignored`);
    const covered = [...existing, area].reduce((sum, a) => sum + a.width * a.height, 0);
    if (covered > MAX_SHARE * c.width * c.height) {
      throw new ValidationError('at most half of a screenshot can be ignored. To check only one part of a page, capture that element instead');
    }
    await tx.query(
      `INSERT INTO ignored_areas (capture_definition_id, viewport, x, y, width, height, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [c.def, c.viewport, area.x, area.y, area.width, area.height, area.reason, actor]);
    await audit(tx, actor, 'ignored_area.add', c.def, { viewport: c.viewport, ...area });
    return areasOf(tx, c.def, c.viewport);
  });
}

/** Compares an area again from the next run on. Returns false when there is no such area. */
export async function removeIgnoredArea(db: Db, id: string, actor: string): Promise<boolean> {
  return withTx(db, async (tx) => {
    const a = (await tx.query<Area & { def: string; viewport: string; reason: string }>(
      'DELETE FROM ignored_areas WHERE id = $1 RETURNING capture_definition_id AS def, viewport, x, y, width, height, reason', [id])).rows[0];
    if (!a) return false;
    const { def, ...details } = a;
    await audit(tx, actor, 'ignored_area.remove', def, details);
    return true;
  });
}
