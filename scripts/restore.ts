// Usage: npm run restore -- <backup-directory>
// Restores into an empty database with the same schema version. Stop the server first.
import path from 'node:path';
import { openCli } from './cli-common.js';
import { restoreFrom } from '../src/server/services/backup.js';

const src = process.argv[2];
if (!src) throw new Error('usage: npm run restore -- <backup-directory>');
const cli = await openCli();
try {
  const m = await restoreFrom(cli.db, path.resolve(src), { objectsDir: path.join(cli.config.dataDir, 'objects'), scriptsDir: cli.config.scriptsDir });
  console.log(`restored backup from ${m.createdAt}: ${Object.entries(m.tables).map(([t, v]) => `${t}=${v.rows}`).join(' ')}`);
} finally {
  await cli.close();
}
