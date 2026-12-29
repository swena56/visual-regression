import { readFile } from 'node:fs/promises';
import type { Config } from '../config.js';
import { withTx, type Db, type Tx } from '../db/index.js';
import { groupsUsed, type ScenarioSteps, type Step } from '../../shared/steps.js';
import type { UnstableElement } from '../../shared/explanation.js';
import { splitKey, type ScenarioTable } from '../../shared/table.js';
import { resolveScriptPath, saveScript } from '../routes/scenarios.js';
import { withDefaults, type ProjectSettingsT } from '../routes/schemas.js';
import { compileSteps, readScript } from '../scripts/builder.js';
import { SDK_PACKAGE } from '../scripts/sdkPackage.js';
import { audit, ValidationError } from './references.js';

/** Long enough to fix a page, short enough that nobody forgets about it. */
export const MAX_ASIDE_DAYS = 90;
const today = `(now() AT TIME ZONE 'UTC')::date`;

export interface Aside { reason: string; until: string; by: string }
export interface OwnLimits { maxMismatchPct: number | null; colorThreshold: number | null; reason: string; by: string }

/** The columns that `ownSettings` reads, for a query on capture_definitions. */
export const SETTINGS_COLUMNS = `max_mismatch_pct, color_threshold, limits_reason, limits_by, aside_reason, aside_by, aside_until::text AS aside_until, aside_until >= ${today} AS aside_now`;
export interface SettingsRow {
  max_mismatch_pct: number | null; color_threshold: number | null; limits_reason: string | null; limits_by: string | null;
  aside_reason: string | null; aside_by: string | null; aside_until: string | null; aside_now: boolean | null;
}
export function ownSettings(d: SettingsRow): { limits: OwnLimits | null; aside: Aside | null } {
  return {
    limits: d.max_mismatch_pct === null && d.color_threshold === null ? null
      : { maxMismatchPct: d.max_mismatch_pct, colorThreshold: d.color_threshold, reason: d.limits_reason ?? '', by: d.limits_by ?? '' },
    aside: d.aside_now ? { reason: d.aside_reason ?? '', until: d.aside_until!, by: d.aside_by ?? '' } : null,
  };
}

/** What applies to a checkpoint: the project's comparison settings, with its own limits over them. */
export function comparisonFor(settings: ProjectSettingsT, limits: OwnLimits | null): ProjectSettingsT['comparison'] {
  return {
    ...settings.comparison,
    ...(limits?.maxMismatchPct != null ? { maxMismatchPct: limits.maxMismatchPct } : {}),
    ...(limits?.colorThreshold != null ? { colorThreshold: limits.colorThreshold } : {}),
  };
}

/** The settings of the checkpoint a capture belongs to, or null when there is no such capture. */
export async function settingsForCapture(db: Pick<Db, 'query'>, captureId: string) {
  const d = (await db.query<SettingsRow & { settings: unknown }>(
    `SELECT ${SETTINGS_COLUMNS}, p.settings FROM capture_definitions d JOIN scenarios s ON s.id = d.scenario_id JOIN projects p ON p.id = s.project_id
      WHERE d.id = (SELECT capture_definition_id FROM captures WHERE id = $1)`, [captureId])).rows[0];
  if (!d) return null;
  const { maxMismatchPct, colorThreshold } = withDefaults(d.settings).comparison;
  return { ...ownSettings(d), project: { maxMismatchPct, colorThreshold }, maxAsideDays: MAX_ASIDE_DAYS };
}

async function change(db: Db, captureId: string, work: (tx: Tx, definitionId: string) => Promise<void>) {
  return withTx(db, async (tx) => {
    const d = (await tx.query<{ id: string }>(
      'SELECT id FROM capture_definitions WHERE id = (SELECT capture_definition_id FROM captures WHERE id = $1) FOR UPDATE', [captureId])).rows[0];
    if (!d) return null;
    await work(tx, d.id);
    return settingsForCapture(tx, captureId);
  });
}

/** Sets a checkpoint's own limits, or goes back to the project's. For later runs; results that exist do not change. */
export function setLimits(db: Db, captureId: string, l: { maxMismatchPct: number | null; colorThreshold: number | null; reason: string }, actor: string) {
  const own = l.maxMismatchPct !== null || l.colorThreshold !== null;
  if (own && !l.reason) throw new ValidationError('say why this checkpoint needs limits of its own');
  return change(db, captureId, async (tx, id) => {
    await tx.query('UPDATE capture_definitions SET max_mismatch_pct = $2, color_threshold = $3, limits_reason = $4, limits_by = $5 WHERE id = $1',
      [id, l.maxMismatchPct, l.colorThreshold, own ? l.reason : null, own ? actor : null]);
    await audit(tx, actor, 'checkpoint.limits', id, { ...l });
  });
}

/** Sets a checkpoint aside until a day, or takes it back in. For later runs. */
export function setAside(db: Db, captureId: string, a: { until: string; reason: string } | null, actor: string) {
  return change(db, captureId, async (tx, id) => {
    if (a) {
      if (!a.reason) throw new ValidationError('say why this checkpoint is set aside');
      const ok = (await tx.query<{ ok: boolean }>(`SELECT $1::date BETWEEN ${today} AND ${today} + $2::int AS ok`, [a.until, MAX_ASIDE_DAYS])).rows[0].ok;
      if (!ok) throw new ValidationError(`choose a day from today up to ${MAX_ASIDE_DAYS} days ahead`);
    }
    await tx.query('UPDATE capture_definitions SET aside_until = $2, aside_reason = $3, aside_by = $4 WHERE id = $1', [id, a?.until ?? null, a?.reason ?? null, a ? actor : null]);
    await audit(tx, actor, a ? 'checkpoint.set_aside' : 'checkpoint.take_back', id, { ...a });
  });
}

/** Where a mask has to be added by hand, and what to write there. */
export interface MaskByHand { added: false; where: string; line: string }

/** The steps with a selector added to the masks of a capture step, or where else it has to go. */
export function maskInSteps(spec: ScenarioSteps, groups: Record<string, readonly Step[]>, key: string, selector: string): ScenarioSteps | MaskByHand {
  const captures = (s: Step) => s.type === 'capture' && s.key === key && !s.disabled;
  const i = spec.steps.findIndex(captures);
  if (i < 0) {
    const group = groupsUsed(spec.steps).find((g) => groups[g]?.some(captures));
    if (group) return { added: false, where: `the capture step "${key}" of the step group "${group}", which other scenarios may use`, line: selector };
    return { added: false, where: `the code that captures "${key}"`, line: codeFor(key, selector) };
  }
  const step = spec.steps[i] as Extract<Step, { type: 'capture' }>;
  if (step.mask.includes(selector)) throw new ValidationError(`"${selector}" is already masked in this step; run the scenario again to see the effect`);
  if (step.mask.length >= 20) throw new ValidationError('this capture step already has 20 masks');
  return { ...spec, steps: spec.steps.map((s, k) => (k === i ? { ...step, mask: [...step.mask, selector] } : s)) };
}
const codeFor = (key: string, selector: string) => `await capture(${JSON.stringify(key)}, { mask: [${JSON.stringify(selector)}] });`;

/**
 * Masks an element that kept a page from settling, as a new revision of the scenario's script. The script is read while the
 * scenario is locked, so an edit saved at the same moment is kept. Code written by hand is never changed.
 */
export async function maskUnstable(db: Db, config: Config, captureId: string, selector: string, actor: string): Promise<{ added: true; revision: number } | MaskByHand | null> {
  const c = (await db.query<{ key: string; elements: UnstableElement[] | null; id: string; script_path: string; settings: unknown; data: ScenarioTable | null }>(
    `SELECT d.key, s.data, c.stability->'elements' AS elements, s.id, s.script_path, p.settings
       FROM captures c JOIN capture_definitions d ON d.id = c.capture_definition_id JOIN scenarios s ON s.id = d.scenario_id JOIN projects p ON p.id = s.project_id
      WHERE c.id = $1`, [captureId])).rows[0];
  if (!c) return null;
  if (!c.elements?.some((e) => e.selector === selector)) throw new ValidationError('only an element that kept this page from settling can be masked here');
  const { stepGroups } = withDefaults(c.settings);
  const { key } = splitKey(c.key, c.data);
  let byHand: MaskByHand | undefined;
  class ByHand extends Error {}
  try {
    const saved = await saveScript(db, config, c, async () => {
      const script = readScript(await readFile(resolveScriptPath(config.scriptsDir, c.script_path), 'utf8'));
      const next = script.mode === 'visual' ? maskInSteps(script.spec, stepGroups, key, selector)
        : { added: false as const, where: `the script ${c.script_path}, where it captures "${key}"`, line: codeFor(key, selector) };
      if ('added' in next) { byHand = next; throw new ByHand(); }
      return compileSteps(next, SDK_PACKAGE, stepGroups, c.data?.columns ?? null);
    }, actor, `masked ${selector} in "${key}"`);
    return { added: true, revision: saved.revision };
  } catch (err) {
    if (err instanceof ByHand) return byHand!;
    throw err;
  }
}
