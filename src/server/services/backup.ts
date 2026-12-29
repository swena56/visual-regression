import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { cp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import path from 'node:path';
import type { Db } from '../db/index.js';
import { withTx } from '../db/index.js';

/** Tables in dependency order: parents before children. */
export const BACKUP_TABLES = [
  'projects', 'scenarios', 'script_revisions', 'capture_definitions', 'ignored_areas', 'artifacts', 'reference_heads',
  'runs', 'reference_revisions', 'run_items', 'captures', 'audit_events', 'api_tokens', 'schedules',
  'ui_prompt_cache', 'run_artifacts',
] as const;

export interface Manifest {
  format: 'vr-backup';
  version: 1;
  createdAt: string;
  migrations: string[];
  tables: Record<string, { rows: number; sha256: string }>;
}


const BATCH = 1000;

/**
 * Logical backup: every table as JSON rows, plus the artifact objects and script files. Works with any
 * PostgreSQL the server can reach; no pg_dump needed. Run it while the server is up: all tables are read from
 * one snapshot, and the object files are copied after the rows, so a run finishing mid-backup can only add
 * files, never break references. Rows are streamed through a cursor and written one per line (the file is
 * still a JSON array), so memory use does not grow with the size of a table.
 */
export async function backupTo(db: Db, dir: string, dirs: { objectsDir: string; scriptsDir: string }): Promise<Manifest> {
  await mkdir(path.join(dir, 'tables'), { recursive: true });
  const tables: Manifest['tables'] = {};
  let migrations: string[] = [];
  const client = await db.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    for (const table of BACKUP_TABLES) {
      const out = createWriteStream(path.join(dir, 'tables', `${table}.json`));
      const hash = createHash('sha256');
      const write = async (chunk: string) => {
        hash.update(chunk);
        if (!out.write(chunk)) await once(out, 'drain');
      };
      let rows = 0;
      await write('[\n');
      await client.query(`DECLARE backup_rows NO SCROLL CURSOR FOR SELECT row_to_json(t)::text AS j FROM ${table} t`);
      for (;;) {
        const batch = await client.query<{ j: string }>(`FETCH ${BATCH} FROM backup_rows`);
        for (const r of batch.rows) await write(`${rows++ ? ',\n' : ''}${r.j}`);
        if (batch.rows.length < BATCH) break;
      }
      await client.query('CLOSE backup_rows');
      await write('\n]\n');
      out.end();
      await once(out, 'finish');
      tables[table] = { rows, sha256: hash.digest('hex') };
    }
    migrations = (await client.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map((m) => m.name);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
  if (await exists(dirs.objectsDir)) await cp(dirs.objectsDir, path.join(dir, 'objects'), { recursive: true });
  if (await exists(dirs.scriptsDir)) await cp(dirs.scriptsDir, path.join(dir, 'scripts'), { recursive: true });
  const manifest: Manifest = { format: 'vr-backup', version: 1, createdAt: new Date().toISOString(), migrations, tables };
  await writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return manifest;
}

/**
 * Restores a backup into an empty, migrated database and copies the files back. Refuses to run over existing
 * projects, a backup from a newer server (migrations this server lacks), or any table whose checksum does not
 * match the manifest. A backup from an older server is accepted when its migrations are a prefix of this
 * server's: columns added since then take their defaults, and tables added since then start empty. This relies
 * on migrations only adding to the schema, which is the rule for this project's migrations.
 */
export async function restoreFrom(db: Db, dir: string, dirs: { objectsDir: string; scriptsDir: string }): Promise<Manifest> {
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  if (manifest.format !== 'vr-backup' || manifest.version !== 1) throw new Error('not a version 1 backup');
  const current = (await db.query<{ name: string }>('SELECT name FROM schema_migrations ORDER BY name')).rows.map((m) => m.name);
  const isPrefix = manifest.migrations.length <= current.length && manifest.migrations.every((m, i) => current[i] === m);
  if (!isPrefix) {
    const unknown = manifest.migrations.filter((m) => !current.includes(m));
    throw new Error(unknown.length
      ? `backup is from a newer server (migrations ${unknown.join(', ')} are unknown here); upgrade this server first`
      : `schema mismatch: backup has ${manifest.migrations.join(', ')}; this server has ${current.join(', ')}`);
  }
  // Check every file before touching the database. Tables created by a later migration are absent from older backups.
  const present = BACKUP_TABLES.filter((table) => manifest.tables[table]);
  for (const table of present) {
    if (await fileSha(tableFile(dir, table)) !== manifest.tables[table].sha256) throw new Error(`checksum mismatch in ${table}`);
  }
  await withTx(db, async (tx) => {
    const existing = await tx.query('SELECT count(*)::int AS n FROM projects');
    if (existing.rows[0].n > 0) throw new Error('target database already contains projects; restore needs an empty database');
    for (const table of present) {
      const known = new Set((await tx.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`, [table],
      )).rows.map((c) => c.column_name));
      const insert = async (rows: Record<string, unknown>[]) => {
        if (rows.length === 0) return;
        // Name the backup's columns, so columns added by newer migrations get their defaults instead of NULL.
        const names = Object.keys(rows[0]);
        const missing = names.filter((c) => !known.has(c));
        if (missing.length) throw new Error(`backup column ${table}.${missing[0]} does not exist on this server`);
        const cols = names.map((c) => `"${c.replace(/"/g, '""')}"`).join(', ');
        await tx.query(`INSERT INTO ${table} (${cols}) SELECT ${cols} FROM json_populate_recordset(NULL::${table}, $1::json)`, [JSON.stringify(rows)]);
      };
      let batch: Record<string, unknown>[] = [];
      for await (const row of readRows(tableFile(dir, table))) {
        batch.push(row);
        if (batch.length >= BATCH) { await insert(batch); batch = []; }
      }
      await insert(batch);
    }
    // Keep the audit id sequence ahead of restored rows.
    await tx.query(`SELECT setval(pg_get_serial_sequence('audit_events', 'id'), COALESCE(max(id), 1), max(id) IS NOT NULL) FROM audit_events`);
  });
  if (await exists(path.join(dir, 'objects'))) await copyMissing(path.join(dir, 'objects'), dirs.objectsDir);
  if (await exists(path.join(dir, 'scripts'))) await copyMissing(path.join(dir, 'scripts'), dirs.scriptsDir);
  return manifest;
}

/**
 * Reads a finished backup back: every table against its checksum and row count, every image against its name, which is the
 * fingerprint of its content, and every image the tables speak of. A clean-up on another server may delete images between
 * the tables and the files; `stillExist` tells which of the absent ones should be there. Returns what is wrong, in words; nothing when it is intact.
 */
export async function backupProblems(dir: string, stillExist: (shas: string[]) => Promise<string[]> = async (shas) => shas): Promise<string[]> {
  const problems: string[] = [];
  let manifest: Manifest;
  try {
    manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8')) as Manifest;
  } catch (err) { return [`its manifest cannot be read (${(err as Error).message})`]; }
  const known: string[] = [];
  for (const [table, expected] of Object.entries(manifest.tables)) {
    try {
      if (await fileSha(tableFile(dir, table)) !== expected.sha256) { problems.push(`table ${table} is damaged`); continue; }
      let rows = 0;
      for await (const row of readRows(tableFile(dir, table))) { rows++; if (table === 'artifacts') known.push(String(row.sha256)); }
      if (rows !== expected.rows) problems.push(`table ${table} has ${rows} rows instead of ${expected.rows}`);
    } catch (err) { problems.push(`table ${table} cannot be read (${(err as Error).message})`); }
  }
  const good = new Set<string>();
  const bad: string[] = [];
  const objects = path.join(dir, 'objects');
  if (await exists(objects)) {
    for (const e of await readdir(objects, { recursive: true, withFileTypes: true })) {
      if (!e.isFile()) continue;
      if (await fileSha(path.join(e.parentPath, e.name)).catch(() => '') === e.name) good.add(e.name);
      else bad.push(e.name);
    }
  }
  const absent = known.filter((sha) => !good.has(sha) && !bad.includes(sha));
  const missing = absent.length ? await stillExist(absent) : [];
  const list = (shas: string[]) => `${shas.slice(0, 3).map((s) => s.slice(0, 12)).join(', ')}${shas.length > 3 ? ', …' : ''}`;
  if (bad.length) problems.push(`${bad.length} image(s) are damaged: ${list(bad)}`);
  if (missing.length) problems.push(`${missing.length} image(s) are missing: ${list(missing)}`);
  return problems;
}

const tableFile = (dir: string, table: string) => path.join(dir, 'tables', `${table}.json`);

async function fileSha(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

/**
 * Reads a table file row by row. Files written by this version hold one row per line inside `[` and `]`;
 * older backups hold the whole array on one line and are parsed in one piece.
 */
async function* readRows(file: string): AsyncGenerator<Record<string, unknown>> {
  const lines = createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  let first = true;
  for await (const raw of lines) {
    if (first) {
      first = false;
      if (raw.trim() !== '[') {
        lines.close();
        yield* JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>[];
        return;
      }
      continue;
    }
    const line = raw.trim().replace(/,$/, '');
    if (!line || line === ']') continue;
    yield JSON.parse(line) as Record<string, unknown>;
  }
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
