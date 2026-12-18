import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';

/** Tables in dependency order: parents before children. */
export const BACKUP_TABLES = [
  'projects', 'scenarios', 'script_revisions', 'capture_definitions', 'artifacts', 'reference_heads',
  'runs', 'reference_revisions', 'run_items', 'captures', 'audit_events', 'api_tokens', 'schedules',
] as const;

export interface Manifest {
  format: 'vr-backup';
  version: 1;
  createdAt: string;
  migrations: string[];
  tables: Record<string, { rows: number; sha256: string }>;
}

const sha = (buf: Buffer | string) => createHash('sha256').update(buf).digest('hex');

/**
 * Logical backup: every table as JSON rows, plus the artifact objects and script files. Works with any
 * PostgreSQL the server can reach; no pg_dump needed. Run it while the server is up; it reads a consistent
 * snapshot per table, and the object files are copied after the rows, so a run finishing mid-backup can only
 * add files, never break references.
 */
export async function backupTo(db: Db, dir: string, dirs: { objectsDir: string; scriptsDir: string }): Promise<Manifest> {
  await mkdir(path.join(dir, 'tables'), { recursive: true });
  const tables: Manifest['tables'] = {};
  for (const table of BACKUP_TABLES) {
    const r = await db.query(`SELECT row_to_json(t) AS j FROM ${table} t`);
    const rows = r.rows.map((x) => x.j);
    const body = JSON.stringify(rows);
    await writeFile(path.join(dir, 'tables', `${table}.json`), body);
    tables[table] = { rows: rows.length, sha256: sha(body) };
  }
  const migrations = (await db.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map((m) => m.name);
  if (await exists(dirs.objectsDir)) await cp(dirs.objectsDir, path.join(dir, 'objects'), { recursive: true });
  if (await exists(dirs.scriptsDir)) await cp(dirs.scriptsDir, path.join(dir, 'scripts'), { recursive: true });
  const manifest: Manifest = { format: 'vr-backup', version: 1, createdAt: new Date().toISOString(), migrations, tables };
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

/**
 * Restores a backup into an empty, migrated database and copies the files back. Refuses to run over existing
 * projects, a different schema version, or any table whose checksum does not match the manifest.
 */
export async function restoreFrom(db: Db, dir: string, dirs: { objectsDir: string; scriptsDir: string }): Promise<Manifest> {
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  if (manifest.format !== 'vr-backup' || manifest.version !== 1) throw new Error('not a version 1 backup');
  const current = (await db.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map((m) => m.name);
  if (JSON.stringify(current) !== JSON.stringify(manifest.migrations)) {
    throw new Error(`schema mismatch: backup has ${manifest.migrations.join(', ')}; this server has ${current.join(', ')}`);
  }
  const bodies = new Map<string, string>();
  for (const table of BACKUP_TABLES) {
    const body = await readFile(path.join(dir, 'tables', `${table}.json`), 'utf8');
    if (sha(body) !== manifest.tables[table]?.sha256) throw new Error(`checksum mismatch in ${table}`);
    bodies.set(table, body);
  }
  await withTx(db, async (tx) => {
    const existing = await tx.query('SELECT count(*)::int AS n FROM projects');
    if (existing.rows[0].n > 0) throw new Error('target database already contains projects; restore needs an empty database');
    for (const table of BACKUP_TABLES) {
      const rows = JSON.parse(bodies.get(table)!) as unknown[];
      if (rows.length === 0) continue;
      await tx.query(`INSERT INTO ${table} SELECT * FROM json_populate_recordset(NULL::${table}, $1::json)`, [JSON.stringify(rows)]);
    }
    // Keep the audit id sequence ahead of restored rows.
    await tx.query(`SELECT setval(pg_get_serial_sequence('audit_events', 'id'), COALESCE(max(id), 1), max(id) IS NOT NULL) FROM audit_events`);
  });
  if (await exists(path.join(dir, 'objects'))) await copyMissing(path.join(dir, 'objects'), dirs.objectsDir);
  if (await exists(path.join(dir, 'scripts'))) await copyMissing(path.join(dir, 'scripts'), dirs.scriptsDir);
  return manifest;
}

async function exists(p: string): Promise<boolean> {
  return stat(p).then(() => true, () => false);
}

/** Copies files that are not already present; never overwrites a script that exists on the target. */
async function copyMissing(from: string, to: string): Promise<void> {
  await mkdir(to, { recursive: true });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) await copyMissing(src, dst);
    else if (!(await exists(dst))) await cp(src, dst);
  }
}
