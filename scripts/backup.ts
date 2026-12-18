// Usage: npm run backup -- <destination-directory>
// Writes table dumps (JSON), the artifact objects, the scripts and a manifest with checksums.
import path from 'node:path';
import { mkdir, stat } from 'node:fs/promises';
import { openCli } from './cli-common.js';
import { backupTo } from '../src/server/services/backup.js';

const dest = process.argv[2];
if (!dest) throw new Error('usage: npm run backup -- <destination-directory>');
const target = path.resolve(dest);
if (await stat(target).then(() => true, () => false)) {
  throw new Error(`${target} already exists; choose a new directory so an older backup is never overwritten`);
}
await mkdir(target, { recursive: true });
const cli = await openCli();
try {
  const m = await backupTo(cli.db, target, { objectsDir: path.join(cli.config.dataDir, 'objects'), scriptsDir: cli.config.scriptsDir });
  const rows = Object.entries(m.tables).map(([t, v]) => `${t}=${v.rows}`).join(' ');
  console.log(`backup written to ${target}\n${rows}`);
} finally {
  await cli.close();
}
