import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { withTx, type Db } from '../db/index.js';
import { readScript } from '../scripts/builder.js';
import { audit, ValidationError } from './references.js';

export interface DeletedProject {
  name: string;
  /** Script files left in place: hand-written, or used by another scenario. */
  keptScripts: string[];
}

/**
 * Deletes a project with its scenarios, runs, references and their history. `name` must be the project's name, so a
 * wrong id cannot delete the wrong project. Script files the builder generated go too; hand-written ones are kept.
 * Images are shared between projects, so they are left to the next clean-up, which removes those nothing uses.
 * Returns null when there is no such project.
 */
export async function deleteProject(db: Db, scriptsDir: string, req: { id: string; name: string; actor: string }): Promise<DeletedProject | null> {
  const scripts = await withTx(db, async (tx) => {
    // Also holds back new runs of this project until the transaction ends.
    const project = (await tx.query<{ name: string }>('SELECT name FROM projects WHERE id = $1 FOR UPDATE', [req.id])).rows[0];
    if (!project) return null;
    if (project.name !== req.name) throw new ValidationError(`the name does not match: this project is called "${project.name}"`);
    // Locked, so a worker cannot claim a queued item meanwhile.
    const active = (await tx.query<{ status: string }>(
      `SELECT i.status FROM run_items i JOIN runs r ON r.id = i.run_id
        WHERE r.project_id = $1 AND i.status IN ('queued', 'running') FOR UPDATE OF i`, [req.id])).rows;
    if (active.some((i) => i.status === 'running')) throw new ValidationError('a run of this project is in progress; cancel it or wait for it to finish');
    const files = (await tx.query<{ script_path: string; shared: boolean }>(
      `SELECT s.script_path, EXISTS (SELECT 1 FROM scenarios o WHERE o.script_path = s.script_path AND o.project_id <> $1) AS shared
         FROM scenarios s WHERE s.project_id = $1 ORDER BY s.script_path`, [req.id])).rows;
    await tx.query(`SELECT set_config('vr.deleting_project', 'on', true)`);
    await tx.query('DELETE FROM projects WHERE id = $1', [req.id]);
    await tx.query(`SELECT set_config('vr.deleting_project', '', true)`);
    await audit(tx, req.actor, 'project.delete', req.id, { name: project.name, scenarios: files.length });
    return files;
  });
  return scripts && { name: req.name, keptScripts: await removeScripts(scriptsDir, scripts) };
}

/**
 * Deletes one scenario with its captures, references and their history, and runs that contained nothing else. The same
 * rules as for a project: the name must match, it must not be running, and a hand-written script file is kept.
 */
export async function deleteScenario(db: Db, scriptsDir: string, req: { id: string; name: string; actor: string }): Promise<DeletedProject | null> {
  const script = await withTx(db, async (tx) => {
    const s = (await tx.query<{ name: string; project_id: string; script_path: string }>(
      'SELECT name, project_id, script_path FROM scenarios WHERE id = $1 FOR UPDATE', [req.id])).rows[0];
    if (!s) return null;
    if (s.name !== req.name) throw new ValidationError(`the name does not match: this scenario is called "${s.name}"`);
    // Locked, so a worker cannot claim a queued item meanwhile.
    const active = (await tx.query(
      `SELECT 1 FROM run_items WHERE scenario_id = $1 AND status IN ('queued', 'running') FOR UPDATE`, [req.id])).rowCount;
    if (active) throw new ValidationError('this scenario is waiting or running in a run; cancel the run or wait for it to finish');
    const shared = !!(await tx.query('SELECT 1 FROM scenarios WHERE script_path = $1 AND id <> $2', [s.script_path, req.id])).rowCount;
    const runs = (await tx.query<{ id: string }>(
      `SELECT r.id FROM runs r WHERE r.id IN (SELECT run_id FROM run_items WHERE scenario_id = $1)
          AND NOT EXISTS (SELECT 1 FROM run_items i WHERE i.run_id = r.id AND i.scenario_id <> $1)`, [req.id])).rows.map((r) => r.id);
    await tx.query(`SELECT set_config('vr.deleting_project', 'on', true)`);
    await tx.query('DELETE FROM scenarios WHERE id = $1', [req.id]);
    await tx.query(`SELECT set_config('vr.deleting_project', '', true)`);
    // A run left without any scenario would look as if it had checked nothing.
    await tx.query('DELETE FROM runs WHERE id = ANY($1) AND NOT EXISTS (SELECT 1 FROM reference_revisions v WHERE v.source_run_id = runs.id)', [runs]);
    await audit(tx, req.actor, 'scenario.delete', req.id, { name: s.name, project: s.project_id });
    return { script_path: s.script_path, shared };
  });
  return script && { name: req.name, keptScripts: await removeScripts(scriptsDir, [script]) };
}

/** Deletes script files the builder generated. Returns those left in place. */
async function removeScripts(scriptsDir: string, scripts: { script_path: string; shared: boolean }[]): Promise<string[]> {
  // Files go after the rows commit: a file left behind is harmless, a scenario without its file is not.
  const keptScripts: string[] = [];
  const root = path.resolve(scriptsDir) + path.sep;
  for (const s of scripts) {
    const file = path.resolve(scriptsDir, s.script_path);
    try {
      if (s.shared || !file.startsWith(root) || readScript(await readFile(file, 'utf8')).mode !== 'visual') keptScripts.push(s.script_path);
      else await unlink(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') keptScripts.push(s.script_path);
    }
  }
  return keptScripts;
}
