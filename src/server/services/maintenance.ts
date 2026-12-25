import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { backupTo } from './backup.js';
import { reportCommitStatuses } from './commitStatus.js';
import { notify } from './notifications.js';
import { expireDiagnostics } from './diagnostics.js';
import { brokenReferences } from './references.js';
import { applyRetention } from './retention.js';

interface Deps { db: Db; store: ArtifactStore; config: Config; log: (msg: string) => void }

/** A failed task is tried again after this long, or after its normal interval when that is shorter. */
const RETRY_HOURS = 1;
/** A task that never reported back was cut off by a restart, or is still running on another server. */
const UNFINISHED_HOURS = 6;
/** Folders made here. Anything else in BACKUP_DIR, such as backups made by hand, is never touched. */
const AUTOMATIC = /^auto-\d{8}T\d{6}Z$/;
const UNFINISHED = /^auto-\d{8}T\d{6}Z\.partial$/;

export interface MaintenanceTask {
  task: 'backup' | 'retention' | 'diagnostics' | 'integrity';
  intervalHours: number;
  run: () => Promise<string>;
}

/** Writes a new backup under BACKUP_DIR, then deletes the oldest automatic ones beyond the number to keep. */
export async function automaticBackup({ db, config }: Pick<Deps, 'db' | 'config'>, now = new Date()): Promise<string> {
  const dir = config.backupDir!;
  await mkdir(dir, { recursive: true });
  for (const name of (await readdir(dir)).filter((n) => UNFINISHED.test(n))) await rm(path.join(dir, name), { recursive: true, force: true });
  const name = `auto-${now.toISOString().replace(/[-:]|\.\d+/g, '')}`;
  const partial = path.join(dir, `${name}.partial`);
  // Backups hold token hashes and encrypted passwords: readable by the server's user only.
  await mkdir(partial, { mode: 0o700 });
  try {
    await backupTo(db, partial, { objectsDir: path.join(config.dataDir, 'objects'), scriptsDir: config.scriptsDir });
    // The final name appears only once everything is written, so a folder without ".partial" is always complete.
    await rename(partial, path.join(dir, name));
  } catch (err) {
    await rm(partial, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  const old = (await readdir(dir)).filter((n) => AUTOMATIC.test(n)).sort().slice(0, -config.backupKeep);
  for (const n of old) await rm(path.join(dir, n), { recursive: true, force: true });
  return `${path.join(dir, name)}${old.length ? `; deleted ${old.length} older` : ''}`;
}

export function maintenanceTasks(deps: Deps): MaintenanceTask[] {
  const { db, store, config } = deps;
  const tasks: MaintenanceTask[] = [];
  // Backup first: when both are due, what retention deletes is still in the backup.
  if (config.backupDir) tasks.push({ task: 'backup', intervalHours: config.backupIntervalHours, run: () => automaticBackup(deps) });
  if (config.retentionIntervalHours > 0) {
    tasks.push({
      task: 'retention', intervalHours: config.retentionIntervalHours,
      run: async () => {
        const plan = await applyRetention(db, store, 'maintenance');
        return `deleted ${plan.runs.length} run(s) and ${plan.artifacts.length} image(s), ${(plan.bytes / 1e6).toFixed(1)} MB`;
      },
    });
  }
  // Not a matter of choice like retention: these files are made to be temporary.
  tasks.push({
    task: 'diagnostics', intervalHours: 1,
    run: async () => { const r = await expireDiagnostics(deps); return `removed ${r.expired} expired diagnostic file(s), ${(r.bytes / 1e6).toFixed(1)} MB`; },
  });
  tasks.push({
    task: 'integrity', intervalHours: 24,
    run: async () => {
      const { checked, broken } = await brokenReferences(db, (sha) => store.read(sha));
      if (broken.length) throw new Error(`${broken.length} of ${checked} reference image(s) are missing or damaged: ${broken.slice(0, 5).map((b) => `${b.project} / ${b.scenario} / ${b.key} [${b.viewport}] r${b.revision}`).join(', ')}`);
      return `checked ${checked} reference image(s), all intact`;
    },
  });
  return tasks;
}

/**
 * Runs a task if it is due. The claim is a single statement on the shared database, so of several servers only one
 * runs it, and a restart does not run it early.
 */
export async function runIfDue(db: Db, t: MaintenanceTask, log: (msg: string) => void): Promise<boolean> {
  const claimed = await db.query(
    `INSERT INTO maintenance (task, started_at) VALUES ($1, now())
     ON CONFLICT (task) DO UPDATE SET started_at = now(), finished_at = NULL
       WHERE maintenance.started_at <= now() - (CASE WHEN maintenance.finished_at IS NULL THEN least($2::int, $4::int)
                                                         WHEN maintenance.error IS NOT NULL THEN least($2::int, $3::int) ELSE $2::int END) * interval '1 hour'
     RETURNING task`,
    [t.task, t.intervalHours, RETRY_HOURS, UNFINISHED_HOURS]);
  if (!claimed.rowCount) return false;
  try {
    const result = await t.run();
    await db.query('UPDATE maintenance SET finished_at = now(), succeeded_at = now(), error = NULL, result = $2 WHERE task = $1', [t.task, result]);
    log(`${t.task}: ${result}`);
  } catch (err) {
    const message = (err as Error).message.slice(0, 1000);
    log(`${t.task} failed: ${message}`);
    await db.query('UPDATE maintenance SET finished_at = now(), error = $2 WHERE task = $1', [t.task, message]);
  }
  return true;
}

/** Periodic work besides schedules: commit statuses and notifications every few seconds, backups and clean-up when due. */
export function startMaintenance(deps: Deps): () => Promise<void> {
  const { db, config, log } = deps;
  const tasks = maintenanceTasks(deps);
  /** Repeats `work` with a pause in between, never overlapping itself. A database that is away must not end the server. */
  const repeat = (work: () => Promise<unknown>, everyMs: number) => {
    let current: Promise<unknown> | null = null;
    const tick = () => {
      current ??= work().catch((err) => log(`maintenance error: ${(err as Error).message}`)).finally(() => { current = null; });
    };
    const timer = setInterval(tick, everyMs);
    tick();
    return async () => { clearInterval(timer); await current; };
  };
  const stops = [
    ...(config.githubToken ? [repeat(() => reportCommitStatuses(db, config, log), 5_000)] : []),
    ...(config.notifyWebhookUrl ? [repeat(() => notify(db, config, log), 10_000)] : []),
    ...(tasks.length ? [repeat(async () => { for (const t of tasks) await runIfDue(db, t, log); }, 60_000)] : []),
  ];
  return async () => { await Promise.all(stops.map((stop) => stop())); };
}

/** For the admin page: what is switched on, when it last worked, and what went wrong. */
export async function maintenanceStatus({ db, config }: Pick<Deps, 'db' | 'config'>) {
  const rows = new Map((await db.query<{ task: string }>(
    'SELECT task, started_at, finished_at, succeeded_at, error, result FROM maintenance')).rows.map((r) => [r.task, r]));
  const of = (task: string, enabled: boolean, intervalHours: number) => ({ started_at: null, finished_at: null, succeeded_at: null, error: null, result: null, ...rows.get(task), task, enabled, intervalHours });
  return [
    { ...of('backup', !!config.backupDir, config.backupIntervalHours), keep: config.backupKeep },
    of('retention', config.retentionIntervalHours > 0, config.retentionIntervalHours),
    of('diagnostics', true, 1),
    of('integrity', true, 24),
  ];
}

/** Refuses a backup folder that would be copied into itself, or that cannot be written. */
export async function backupDirProblem(config: Pick<Config, 'backupDir' | 'dataDir' | 'scriptsDir'>): Promise<string | null> {
  if (!config.backupDir) return null;
  for (const copied of [path.join(config.dataDir, 'objects'), config.scriptsDir]) {
    const rel = path.relative(copied, config.backupDir);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return `BACKUP_DIR must not be inside ${copied}, which is part of every backup`;
  }
  try {
    await mkdir(config.backupDir, { recursive: true });
    if (!(await stat(config.backupDir)).isDirectory()) return `BACKUP_DIR ${config.backupDir} is not a folder`;
  } catch (err) {
    return `BACKUP_DIR cannot be used: ${(err as Error).message}`;
  }
  return null;
}
