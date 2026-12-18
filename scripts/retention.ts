// Usage: npm run retention            (preview: what would be deleted)
//        npm run retention -- --apply (delete it)
// Only projects with retentionDays set are affected. Promoted-reference provenance is never deleted.
import { openCli } from './cli-common.js';
import { applyRetention, planRetention } from '../src/server/services/retention.js';

const apply = process.argv.includes('--apply');
const cli = await openCli();
try {
  const plan = apply ? await applyRetention(cli.db, cli.store, 'cli') : await planRetention(cli.db);
  console.log(`${apply ? 'deleted' : 'would delete'}: ${plan.runs.length} run(s), ${plan.artifacts.length} image(s), ${(plan.bytes / 1e6).toFixed(1)} MB`);
  for (const r of plan.runs.slice(0, 20)) console.log(`  run ${r.id} (${r.project}) finished ${r.finishedAt}`);
  if (!apply && plan.runs.length) console.log('run again with --apply to delete');
} finally {
  await cli.close();
}
