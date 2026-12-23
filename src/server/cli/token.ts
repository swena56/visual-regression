// Usage:
//   npm run token -- create <name> <viewer|editor|reviewer|admin> [--expires-days N]
//   npm run token -- list
//   npm run token -- revoke <name>
// The first token turns on access control for the API. Use it to sign in to the web UI or in CI (VR_TOKEN).
import { openCli } from './cli-common.js';
import { audit } from '../services/references.js';
import { generateToken, hashToken, ROLES, TOKEN_USABLE } from '../security/auth.js';

const argv = process.argv.slice(2);
const flag = argv.indexOf('--expires-days');
const expiresDays = flag >= 0 ? Number(argv[flag + 1]) : null;
if (flag >= 0) argv.splice(flag, 2);
const [cmd, name, role] = argv;
const cli = await openCli();
try {
  if (cmd === 'create') {
    if (!name || !ROLES.includes(role as never)) throw new Error(`usage: create <name> <${ROLES.join('|')}> [--expires-days N]`);
    if (expiresDays !== null && !(Number.isInteger(expiresDays) && expiresDays >= 1 && expiresDays <= 3650)) {
      throw new Error('--expires-days must be a whole number from 1 to 3650');
    }
    const token = generateToken();
    const r = await cli.db.query(
      `INSERT INTO api_tokens (name, role, token_hash, created_by, expires_at)
       VALUES ($1, $2, $3, $4, CASE WHEN $5::int IS NULL THEN NULL ELSE now() + $5::int * interval '1 day' END)
       RETURNING expires_at`,
      [name, role, hashToken(token), 'cli', expiresDays]);
    await cli.db.query(`INSERT INTO audit_events (actor, action, target, details) VALUES ('cli', 'token.create', $1, $2)`,
      [name, JSON.stringify({ role, expiresInDays: expiresDays })]);
    const until = r.rows[0].expires_at ? ` It expires ${new Date(r.rows[0].expires_at).toISOString()}.` : '';
    console.log(`created ${role} token "${name}".${until} Copy it now; it is not shown again:\n${token}`);
  } else if (cmd === 'list') {
    const r = await cli.db.query('SELECT name, role, created_at, last_used_at, expires_at, revoked_at FROM api_tokens ORDER BY created_at');
    console.table(r.rows);
  } else if (cmd === 'revoke') {
    if (!name) throw new Error('usage: revoke <name>');
    const left = await cli.db.query(`SELECT count(*)::int AS n FROM api_tokens WHERE role = 'admin' AND ${TOKEN_USABLE} AND name <> $1`, [name]);
    const target = await cli.db.query('SELECT role FROM api_tokens WHERE name = $1 AND revoked_at IS NULL', [name]);
    if (!target.rowCount) throw new Error(`no active token named "${name}"`);
    if (target.rows[0].role === 'admin' && left.rows[0].n === 0) throw new Error('cannot revoke the last active admin token');
    await cli.db.query('UPDATE api_tokens SET revoked_at = now() WHERE name = $1 AND revoked_at IS NULL', [name]);
    console.log(`revoked "${name}"`);
  } else {
    throw new Error('usage: create | list | revoke');
  }
} finally {
  await cli.close();
}
void audit;
