import { cp, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config.js';
import type { Db } from '../db/index.js';
import type { ArtifactStore } from '../storage/artifacts.js';
import { backupProblems, backupTo } from './backup.js';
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
const DAMAGED = /^auto-\d{8}T\d{6}Z\.damaged$/;

export interface MaintenanceTask {
  task: 'backup' | 'retention' | 'diagnostics' | 'integrity';
  intervalHours: number;
  run: () => Promise<string>;
}

/** Newest first. */
const automaticIn = async (dir: string) => (await readdir(dir)).filter((n) => AUTOMATIC.test(n)).sort().reverse();
const stamp = (d: Date) => d.toISOString().replace(/[-:]|\.\d+/g, '');
const madeAt = (name: string) => Date.parse(name.replace(/^auto-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, '$1-$2-$3T$4:$5:$6Z'));

/**
 * Fills a new folder in `dir` under a name that only appears once everything is written and read back. One that turns out
 * damaged is kept as `<name>.damaged`, only the newest, because most of it can still be of use, and never replaces a good one.
 */
async function writeChecked(db: Db, dir: string, name: string, fill: (to: string) => Promise<unknown>): Promise<void> {
  for (const n of (await readdir(dir)).filter((x) => UNFINISHED.test(x))) await rm(path.join(dir, n), { recursive: true, force: true });
  const partial = path.join(dir, `${name}.partial`);
  // Backups hold token hashes and encrypted passwords: readable by the server's user only.
  await mkdir(partial, { mode: 0o700 });
  let problems: string[];
  try {
    await fill(partial);
    problems = await backupProblems(partial, async (shas) => (await db.query<{ sha256: string }>('SELECT sha256 FROM artifacts WHERE sha256 = ANY($1)', [shas])).rows.map((r) => r.sha256));
  } catch (err) {
    await rm(partial, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
  if (!problems.length) { await rename(partial, path.join(dir, name)); return; }
  for (const n of (await readdir(dir)).filter((x) => DAMAGED.test(x))) await rm(path.join(dir, n), { recursive: true, force: true });
  await rename(partial, path.join(dir, `${name}.damaged`));
  throw new Error(`the new backup in ${dir} is damaged: ${problems.join('; ')}. Earlier backups were kept`);
}

async function prune(dir: string, keep: number): Promise<number> {
  const old = (await automaticIn(dir)).slice(keep);
  for (const n of old) await rm(path.join(dir, n), { recursive: true, force: true });
  return old.length;
}

/**
 * Writes a new backup under BACKUP_DIR, reads it back, copies it to BACKUP_COPY_DIR when that is set, and then deletes the
 * oldest automatic ones beyond the number to keep.
 */
export async function automaticBackup({ db, config }: Pick<Deps, 'db' | 'config'>, now = new Date()): Promise<string> {
  const dir = config.backupDir!;
  const second = config.backupCopyDir;
  await mkdir(dir, { recursive: true });
  let name = `auto-${stamp(now)}`;
  // When only the copy failed, the task runs again within the hour. A new backup each time would push out the older ones.
  const last = (await automaticIn(dir))[0];
  const again = !!second && !!last && now.getTime() - madeAt(last) < config.backupIntervalHours * 3_600_000 && !(await readdir(second).catch((): string[] => [])).includes(last);
  if (again) name = last;
  else await writeChecked(db, dir, name, (to) => backupTo(db, to, { objectsDir: path.join(config.dataDir, 'objects'), scriptsDir: config.scriptsDir }));
  let deleted = await prune(dir, config.backupKeep);
  if (second) {
    // Not created here: a missing folder means the other disk is not there, and a new one would be on this disk.
    if (!(await stat(second).then((s) => s.isDirectory(), () => false))) throw new Error(`the backup was made, but not copied: BACKUP_COPY_DIR ${second} is not there`);
    await writeChecked(db, second, name, (to) => cp(path.join(dir, name), to, { recursive: true }))
      .catch((err: Error) => { throw new Error(`the backup was made, but not copied: ${err.message}`); });
    deleted += await prune(second, config.backupKeep);
  }
  return `${path.join(dir, name)}, read back and intact${second ? `; copied to ${second}` : ''}${deleted ? `; deleted ${deleted} older` : ''}`;
}

/** Whether the second folder protects against losing the first one's disk. */
export async function backupCopyState(config: Pick<Config, 'backupDir' | 'backupCopyDir'>): Promise<'none' | 'missing' | 'same_disk' | 'ok'> {
  if (!config.backupCopyDir) return 'none';
  const [a, b] = await Promise.all([config.backupDir!, config.backupCopyDir].map((d) => stat(d).catch(() => null)));
  return !b ? 'missing' : a && a.dev === b.dev ? 'same_disk' : 'ok';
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
    { ...of('backup', !!config.backupDir, config.backupIntervalHours), keep: config.backupKeep, copy: await backupCopyState(config) },
    of('retention', config.retentionIntervalHours > 0, config.retentionIntervalHours),
    of('diagnostics', true, 1),
    of('integrity', true, 24),
  ];
}

/** Refuses a backup folder that would be copied into itself, or that cannot be written. */
export async function backupDirProblem(config: Pick<Config, 'backupDir' | 'dataDir' | 'scriptsDir'> & Partial<Pick<Config, 'backupCopyDir'>>): Promise<string | null> {
  if (!config.backupDir) return null;
  for (const copied of [path.join(config.dataDir, 'objects'), config.scriptsDir]) {
    const rel = path.relative(copied, config.backupDir);
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return `BACKUP_DIR must not be inside ${copied}, which is part of every backup`;
  }
  if (config.backupCopyDir) {
    const inside = (parent: string, child: string) => { const rel = path.relative(parent, child); return !rel.startsWith('..') && !path.isAbsolute(rel); };
    for (const other of [config.backupDir, path.join(config.dataDir, 'objects'), config.scriptsDir]) {
      if (inside(other, config.backupCopyDir) || inside(config.backupCopyDir, config.backupDir)) return `BACKUP_COPY_DIR must be apart from ${other}`;
    }
  }
  try {
    await mkdir(config.backupDir, { recursive: true });
    if (!(await stat(config.backupDir)).isDirectory()) return `BACKUP_DIR ${config.backupDir} is not a folder`;
  } catch (err) {
    return `BACKUP_DIR cannot be used: ${(err as Error).message}`;
  }
  return null;
}
