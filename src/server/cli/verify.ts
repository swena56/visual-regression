// Usage: npm run verify
// Reads every current reference image and checks it against its fingerprint. Exit code 1 when one is missing or damaged.
import { openCli } from './cli-common.js';
import { brokenReferences } from '../services/references.js';

const cli = await openCli();
try {
  const { checked, broken } = await brokenReferences(cli.db, (sha) => cli.store.read(sha));
  for (const b of broken) console.log(`  ${b.project} / ${b.scenario} / ${b.key} [${b.viewport}]${b.branch ? ` on ${b.branch}` : ''} r${b.revision}: ${b.problem}`);
  console.log(`checked ${checked} reference image(s): ${broken.length ? `${broken.length} missing or damaged` : 'all intact'}`);
  if (broken.length) process.exitCode = 1;
} finally {
  await cli.close();
}
