import type { Tx } from '../db/index.js';
import { groupsUsed, type ScenarioSteps, type Step } from '../../shared/steps.js';
import type { ScenarioTable } from '../../shared/table.js';
import { audit, ConflictError, ValidationError } from './references.js';

export interface Rename { from: string; to: string }

/**
 * Gives checkpoints new keys. Their references (every viewport, browser and branch), history and captures stay attached,
 * because those belong to the checkpoint's id. Renames apply together, so two checkpoints can swap keys.
 *
 * If a run already captured something under the new key, but nothing was ever approved for it, that is the same checkpoint
 * after its script was edited: its captures are joined to this one. If it has references of its own, nothing is changed.
 * A checkpoint no run has captured yet has nothing to rename. In a scenario with a table, the checkpoint of every row is
 * renamed, also of rows that are no longer in it.
 */
export async function renameCheckpoints(tx: Tx, scenarioId: string, renames: Rename[], actor: string): Promise<void> {
  const changes = renames.filter((r) => r.from !== r.to);
  if (!changes.length) return;
  if (new Set(changes.map((r) => r.from)).size !== changes.length || new Set(changes.map((r) => r.to)).size !== changes.length) {
    throw new ValidationError('a checkpoint can be renamed once, and to a key of its own');
  }
  // Locked, so a worker cannot start this scenario with the old key meanwhile.
  const active = (await tx.query<{ status: string }>(
    `SELECT status FROM run_items WHERE scenario_id = $1 AND status IN ('queued', 'running') FOR UPDATE`, [scenarioId])).rows;
  if (active.some((i) => i.status === 'running')) throw new ValidationError('this scenario is running; rename the checkpoint when the run has finished');

  const ids = new Map((await tx.query<{ id: string; key: string }>(
    'SELECT id, key FROM capture_definitions WHERE scenario_id = $1 FOR UPDATE', [scenarioId])).rows.map((d) => [d.key, d.id]));
  const { data } = (await tx.query<{ data: ScenarioTable | null }>('SELECT data FROM scenarios WHERE id = $1', [scenarioId])).rows[0];
  const rows = data ? [...new Set([...ids.keys()].filter((k) => k.includes('.')).map((k) => k.slice(0, k.indexOf('.') + 1)))] : [];
  const present = changes.flatMap((r) => ['', ...rows].map((row) => ({ from: row + r.from, to: row + r.to }))).filter((r) => ids.has(r.from));
  const moving = new Set(present.map((r) => r.from));
  for (const { from, to } of present) {
    const target = ids.get(to);
    if (!target || moving.has(to)) continue;
    const source = ids.get(from)!;
    const used = (await tx.query<{ approved: boolean; together: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM reference_revisions v JOIN reference_heads h ON h.id = v.head_id WHERE h.capture_definition_id = $1) AS approved,
              EXISTS (SELECT 1 FROM captures a JOIN captures b ON b.run_item_id = a.run_item_id
                       WHERE a.capture_definition_id = $1 AND b.capture_definition_id = $2) AS together`, [target, source])).rows[0];
    if (used.approved || used.together) {
      throw new ConflictError(`"${to}" is already a different checkpoint of this scenario${used.approved ? ', with references of its own' : ''}; choose another key`, { from, to });
    }
    await tx.query('UPDATE captures SET capture_definition_id = $2, reference_head_id = NULL WHERE capture_definition_id = $1', [target, source]);
    await tx.query('DELETE FROM capture_definitions WHERE id = $1', [target]);
  }
  // Through a temporary key, so swapped keys never collide.
  for (const { from } of present) await tx.query(`UPDATE capture_definitions SET key = 'renaming:' || id WHERE id = $1`, [ids.get(from)]);
  for (const { from, to } of present) {
    await tx.query('UPDATE capture_definitions SET key = $2 WHERE id = $1', [ids.get(from), to]);
    await audit(tx, actor, 'reference.rename', ids.get(from)!, { from, to });
  }
}

/** Checkpoint names written as plain text in code: capture('cart', ...). */
const literal = (key: string) => new RegExp(`(\\bcapture\\s*\\(\\s*)(['"\`])${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\2`, 'g');
const mentions = (code: string, key: string) => code.search(literal(key)) >= 0;

const taken = (key: string) => new ConflictError(`"${key}" is already a checkpoint of this scenario; choose another key`, { to: key });
const computed = (key: string) => new ValidationError(
  `the script does not contain capture('${key}') as plain text, so it cannot be changed for you. Change the name in the script first, then rename the reference to match`);

/** Changes a checkpoint name in hand-written code. Returns null when the code already uses the new name. */
export function renameInCode(code: string, from: string, to: string): string | null {
  const [hasOld, hasNew] = [mentions(code, from), mentions(code, to)];
  if (hasOld && hasNew) throw taken(to);
  if (hasOld) return code.replace(literal(from), (_all, call: string, quote: string) => `${call}${quote}${to}${quote}`);
  if (hasNew) return null;
  throw computed(from);
}

/** Changes a checkpoint key in builder steps, custom code steps included. Returns null when no step has to change. */
export function renameInSteps(spec: ScenarioSteps, groups: Record<string, readonly Step[]>, from: string, to: string): ScenarioSteps | null {
  const uses = (s: Step, key: string) => (s.type === 'capture' ? s.key === key : s.type === 'customJs' && mentions(s.code, key));
  const inGroup = (key: string) => groupsUsed(spec.steps).find((g) => groups[g]?.some((s) => uses(s, key)));
  const group = inGroup(from);
  if (group) throw new ValidationError(`this checkpoint comes from the step group "${group}", which other scenarios may use. Open the scenario, unlink the group, then rename it`);
  const own = (key: string) => spec.steps.some((s) => uses(s, key));
  if (!own(from)) {
    // Renamed in the steps earlier, or its step was removed. Only code that builds names could still produce the old one.
    if (!own(to) && !inGroup(to) && spec.steps.some((s) => s.type === 'customJs' && /\bcapture\s*\(/.test(s.code))) throw computed(from);
    return null;
  }
  if (own(to) || inGroup(to)) throw taken(to);
  return {
    ...spec,
    steps: spec.steps.map((s) => {
      if (s.type === 'capture' && s.key === from) return { ...s, key: to };
      return s.type === 'customJs' && mentions(s.code, from) ? { ...s, code: renameInCode(s.code, from, to)! } : s;
    }),
  };
}
