#!/usr/bin/env node
// Runs one project's visual tests on a Visual Regression server and sets the exit code from the results.
//
//   node scripts/vr-ci.mjs --url https://vr.example.internal --project "Storefront" --env staging [--tags smoke]
//
// Token: set VR_TOKEN (create one with `npm run token -- create ci editor`). Needs the viewer role to read
// results and the editor role to start a run.
//
// Exit codes:
//   0  every capture passed
//   1  at least one capture needs attention: visual change, missing baseline, unstable, or a failed script
//   2  no result: the run was cancelled, did not finish, took no captures or skipped an approved page, or there was
//      a usage, network, authorization or server error

const args = parseArgs(process.argv.slice(2));
const url = (args.url || process.env.VR_URL || '').replace(/\/$/, '');
const token = process.env.VR_TOKEN || '';
const timeoutMs = Number(args.timeout ?? 1800) * 1000;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}

function fail(msg, code = 2) {
  console.error(`vr-ci: ${msg}`);
  process.exit(code);
}

async function api(method, path, body) {
  const res = await fetch(url + path, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const detail = data?.message ?? data?.error ?? `HTTP ${res.status}`;
    throw new Error(`${method} ${path}: ${detail}`);
  }
  return data;
}

if (!url || !args.project || !args.env) {
  fail('usage: vr-ci.mjs --url <server> --project <name> --env <environment> [--tags a,b] [--timeout seconds]');
}

try {
  const projects = await api('GET', '/api/projects');
  const project = projects.find((p) => p.name === args.project);
  if (!project) fail(`no project named "${args.project}"`);

  const body = { environment: args.env };
  if (typeof args.tags === 'string') body.tags = args.tags.split(',').map((t) => t.trim()).filter(Boolean);
  const started = await api('POST', `/api/projects/${project.id}/runs`, body);
  console.log(`started run ${started.id} (${started.items} item(s)) on ${args.env}`);

  const deadline = Date.now() + timeoutMs;
  let run;
  for (;;) {
    run = await api('GET', `/api/runs/${started.id}`);
    if (run.status === 'completed' || run.status === 'cancelled') break;
    if (Date.now() > deadline) fail(`run ${started.id} did not finish within ${timeoutMs / 1000}s`);
    await new Promise((r) => setTimeout(r, 3000));
  }

  // The server decides, over the whole run. An older server has no verdict route: that is an error, never a pass.
  const result = await api('GET', `/api/runs/${started.id}/verdict`);
  const total = Object.values(result.captureCounts).reduce((a, b) => a + b, 0);
  console.log(`run ${started.id} ${run.status}: ${total} capture(s)`);
  for (const [status, n] of Object.entries(result.captureCounts)) console.log(`  ${status.padEnd(18)} ${n}`);
  for (const i of result.failedItems) console.log(`  ${i.status}: ${i.scenario} [${i.viewport}] ${i.error ?? ''}`);
  for (const m of result.missingReferences ?? []) console.log(`  not captured: ${m.scenario} / ${m.key} [${m.viewport}]`);
  if (result.missingReferences?.length) console.log('  If these pages were removed on purpose, retire them on the run page (details link below).');
  console.log(`verdict: ${result.verdict}${result.reasons.length ? ` (${result.reasons.join('; ')})` : ''}`);
  console.log(`details: ${url}/#/runs?id=${started.id}`);
  process.exit(result.verdict === 'pass' ? 0 : result.verdict === 'fail' ? 1 : 2);
} catch (err) {
  fail(err.message);
}
