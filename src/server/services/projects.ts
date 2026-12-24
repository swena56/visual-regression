import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { withTx, type Db } from '../db/index.js';
import { readScript } from '../scripts/builder.js';
import { audit, ValidationError } from './references.js';

export interface DeletedProject {
  name: string;
  /** Script files left in place: hand-written, or used by another project. */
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
  if (!scripts) return null;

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
  return { name: req.name, keptScripts };
}
