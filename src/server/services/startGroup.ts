import type { Tx } from '../db/index.js';
import type { Step } from '../../shared/steps.js';
import type { ProjectSettingsT } from '../routes/schemas.js';
import { audit, ValidationError } from './references.js';

/** Why these steps cannot run before a scenario, or null. Custom code that takes a capture is refused when it runs. */
export function startProblem(name: string, steps: readonly Step[] | undefined): string | null {
  if (!steps) return `there is no step group named "${name}"`;
  if (steps.some((s) => s.type === 'capture')) return `the step group "${name}" takes captures, so scenarios cannot start with it; captures belong to a scenario`;
  return null;
}

export function checkStartGroup(settings: ProjectSettingsT, name: string): void {
  const problem = startProblem(name, Object.hasOwn(settings.stepGroups, name) ? settings.stepGroups[name] : undefined);
  if (problem) throw new ValidationError(problem);
}

/** Chooses what a scenario starts with. The caller holds the project row, so the group cannot be deleted meanwhile. */
export async function setStartGroup(tx: Tx, settings: ProjectSettingsT, scenarioId: string, name: string | null, actor: string): Promise<void> {
  if (name !== null) checkStartGroup(settings, name);
  await tx.query('UPDATE scenarios SET start_group = $2, updated_at = now() WHERE id = $1', [scenarioId, name]);
  await audit(tx, actor, 'scenario.start_group', scenarioId, { group: name });
}

/** Scenarios that start with a group. */
export async function startsWith(tx: Pick<Tx, 'query'>, projectId: string, group: string): Promise<string[]> {
  return (await tx.query<{ name: string }>('SELECT name FROM scenarios WHERE project_id = $1 AND start_group = $2 ORDER BY name', [projectId, group])).rows.map((r) => r.name);
}
