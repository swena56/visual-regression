import { readFile } from 'node:fs/promises';
import { adviceFor, connectionProblem } from '../../shared/advice.js';
import type { ProjectSetup } from '../../shared/setup.js';
import { expandGroups, type Step } from '../../shared/steps.js';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import { withDefaults } from '../routes/schemas.js';
import { resolveScriptPath } from '../routes/scenarios.js';
import { readScript } from '../scripts/builder.js';

/** How far a project is from giving useful results on its own, worked out from what is stored. Null when it does not exist. */
export async function projectSetup(db: Db, config: Config, projectId: string): Promise<ProjectSetup | null> {
  const project = (await db.query('SELECT settings FROM projects WHERE id = $1', [projectId])).rows[0];
  if (!project) return null;
  const settings = withDefaults(project.settings);
  const scenarios = (await db.query<{ id: string; name: string; script_path: string; start_group: string | null }>(
    'SELECT id, name, script_path, start_group FROM scenarios WHERE project_id = $1 AND archived_at IS NULL ORDER BY name, id', [projectId])).rows;

  const withoutCapture: ProjectSetup['withoutCapture'] = [];
  const used = new Set<string>();
  const signsIn = (steps: readonly Step[]) => { for (const s of steps) if (s.type === 'authenticate' && !s.disabled) used.add(s.profile); };
  for (const s of scenarios) {
    // Its runs already say that the file is missing.
    const content = await readFile(resolveScriptPath(config.scriptsDir, s.script_path), 'utf8').catch(() => null);
    if (s.start_group) signsIn(settings.stepGroups[s.start_group] ?? []);
    if (content === null) continue;
    const script = readScript(content);
    if (script.mode === 'visual') {
      const steps = expandGroups(script.spec.steps, settings.stepGroups).steps.map((x) => x.step).filter((x) => !x.disabled);
      signsIn(steps);
      // Code of its own can call capture() too.
      if (!steps.some((x) => x.type === 'capture' || (x.type === 'customJs' && /\bcapture\s*\(/.test(x.code)))) withoutCapture.push({ id: s.id, name: s.name });
    } else {
      for (const name of Object.keys(settings.authProfiles)) if (content.includes(name)) used.add(name);
      // Hand-written code may hand capture on to a helper, so only its complete absence counts.
      if (!/\bcapture\b/.test(content)) withoutCapture.push({ id: s.id, name: s.name });
    }
  }

  const facts = (await db.query<{ captured: boolean; approved: boolean; to_review: string | null; automatic: boolean; last_error: string | null }>(
    `SELECT EXISTS (SELECT 1 FROM captures c JOIN runs r ON r.id = c.run_id WHERE r.project_id = $1) AS captured,
            EXISTS (SELECT 1 FROM reference_heads h JOIN capture_definitions d ON d.id = h.capture_definition_id JOIN scenarios s ON s.id = d.scenario_id
                     WHERE s.project_id = $1 AND h.current_revision > 0) AS approved,
            (SELECT c.run_id FROM captures c JOIN runs r ON r.id = c.run_id
              WHERE r.project_id = $1 AND r.status = 'completed' AND c.status = 'missing_reference' AND c.review_status = 'pending' AND NOT c.superseded
              ORDER BY r.created_at DESC LIMIT 1) AS to_review,
            EXISTS (SELECT 1 FROM schedules WHERE project_id = $1 AND enabled) OR EXISTS (SELECT 1 FROM runs WHERE project_id = $1 AND commit_sha IS NOT NULL) AS automatic,
            (SELECT i.error FROM run_items i JOIN runs r ON r.id = i.run_id WHERE r.project_id = $1 AND i.finished_at IS NOT NULL ORDER BY i.finished_at DESC LIMIT 1) AS last_error`,
    [projectId])).rows[0];
  const connection = connectionProblem(facts.last_error);
  return {
    address: Object.keys(settings.environments).length > 0, scenario: scenarios.length > withoutCapture.length, captured: facts.captured, approved: facts.approved, automatic: facts.automatic,
    reviewRunId: facts.to_review, unreachable: connection ? adviceFor(facts.last_error)!.text : null, withoutCapture,
    unusedProfiles: Object.keys(settings.authProfiles).filter((n) => !used.has(n)).sort(),
  };
}
