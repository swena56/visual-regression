#!/usr/bin/env node
// Runs one project's visual tests on a Visual Regression server and sets the exit code from the results.
//
//   node scripts/vr-ci.mjs --url https://vr.example.internal --project "Storefront" --env staging [--tags smoke]
//
// Token: set VR_TOKEN (create one with `npm run token -- create ci editor`). Needs the viewer role to read
// results and the editor role to start a run.
//
// Git: in GitHub Actions and GitLab CI the commit, branch and build link are read from the environment. Elsewhere pass
// --commit <full sha> --branch <name> --repository <owner/name> --build-url <url>. When the server has a GITHUB_TOKEN
// it reports the result on the commit. --no-wait then starts the run and exits 0 at once; make the commit status a
// required check, because the job itself no longer says anything about the result.
//
// --git does that outside a CI system: commit, branch and repository come from the current folder, such as the one a deploy
// script or a Git hook runs in. The run is of what is deployed, so deploy first.
//
// --ca <file> trusts the certificate in this file, for a server whose certificate nobody else vouches for. The app offers it for
// download: project > Run after a deploy.
//
// --base-url <address> tests a preview deployment instead of the environment's own address. Its host has to be on the project's
// list of preview hosts. References and settings are those of --env.
//
// --retry-failed <n> repeats scenario runs that failed or were unstable, up to n times. Visual changes are never repeated.
//
// A connection that drops for a moment does not end the job: requests are repeated for up to two minutes. Starting a run
// carries a key, so repeating it never starts a second one.
//
// Exit codes:
//   0  every capture passed
//   1  at least one capture needs attention: visual change, missing baseline, unstable, or a failed script
//   2  no result: the run was cancelled, did not finish, took no captures or skipped an approved page, or there was
//      a usage, network, authorization or server error

import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import path from 'node:path';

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

/** What the current folder has checked out, for deploy scripts and Git hooks. */
function localGit() {
  const run = (...a) => { try { return execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return ''; } };
  const commit = run('rev-parse', '--verify', 'HEAD');
  if (!commit) fail('--git needs a folder with a Git repository that has a commit; run it there, or pass --commit and --branch');
  const branch = run('symbolic-ref', '--short', '-q', 'HEAD') || undefined;
  if (!branch && typeof args.branch !== 'string') console.warn('vr-ci: warning: no branch is checked out, so the references of the default branch are used. Pass --branch to change that.');
  if (run('status', '--porcelain', '--untracked-files=no')) console.warn(`vr-ci: warning: there are changes that are not in commit ${commit.slice(0, 12)}, for which this run is recorded.`);
  // Only GitHub gets results reported on commits.
  const repository = /^(?:https?:\/\/(?:[^/@]*@)?|ssh:\/\/git@|git@)github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(run('remote', 'get-url', 'origin'))?.[1];
  return { commit, branch, repository };
}

/** The commit under test, from flags or the CI system. Undefined when nothing is known. */
function gitContext(env) {
  const flag = (name) => (typeof args[name] === 'string' ? args[name] : undefined);
  let ci = {};
  if (env.GITHUB_ACTIONS === 'true') {
    // For pull requests GITHUB_SHA is a temporary merge commit; the status belongs on the branch's own commit.
    let pr;
    try { pr = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')).pull_request; } catch { /* no event file */ }
    // A fork may call its branch "main" too; its name must not select the project's main references.
    const fork = pr?.head?.repo && pr.head.repo.full_name !== env.GITHUB_REPOSITORY ? `${pr.head.repo.full_name}:` : '';
    ci = {
      repository: env.GITHUB_REPOSITORY, commit: pr?.head?.sha ?? env.GITHUB_SHA, branch: fork + (env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME),
      pullRequest: pr?.number && { number: pr.number, url: pr.html_url },
      buildUrl: env.GITHUB_RUN_ID && `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    };
  } else if (env.GITLAB_CI === 'true') {
    ci = { commit: env.CI_COMMIT_SHA, branch: env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || env.CI_COMMIT_REF_NAME, buildUrl: env.CI_JOB_URL,
      pullRequest: env.CI_MERGE_REQUEST_IID && { number: Number(env.CI_MERGE_REQUEST_IID), url: `${env.CI_MERGE_REQUEST_PROJECT_URL}/-/merge_requests/${env.CI_MERGE_REQUEST_IID}` } };
  } else if (args.git) ci = localGit();
  const git = Object.fromEntries(Object.entries({
    repository: flag('repository') ?? ci.repository, commit: flag('commit') ?? ci.commit,
    branch: flag('branch') ?? ci.branch, buildUrl: flag('build-url') ?? ci.buildUrl, pullRequest: ci.pullRequest,
  }).filter(([, v]) => v));
  return Object.keys(git).length ? git : undefined;
}

/**
 * The merge base with the default branch and the commits before it, so the server can compare with the references of
 * that moment. Needs enough Git history; without it the server uses the default branch's current references.
 */
function baseCommits(git, defaultBranch) {
  if (!git?.branch || git.branch === defaultBranch) return undefined;
  const run = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  for (const base of [`origin/${defaultBranch}`, defaultBranch]) {
    try {
      const from = run('merge-base', base, git.commit ?? 'HEAD');
      return run('rev-list', '--first-parent', '--max-count=200', from).split('\n');
    } catch { /* not a repository, no such branch, or too little history */ }
  }
  console.warn(`vr-ci: warning: cannot find where "${git.branch}" left "${defaultBranch}", so changes merged there since may show up as differences. `
    + 'Fetch the full history (fetch-depth: 0 in actions/checkout), and check the default branch in the project settings.');
  return undefined;
}

function fail(msg, code = 2) {
  console.error(`vr-ci: ${msg}`);
  process.exit(code);
}

/** Why a certificate was refused, as something to do. Null for any other problem. Waiting does not help here. */
function certificateProblem(err) {
  const code = err.cause?.code ?? '';
  const { host } = new URL(url);
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return `the certificate of ${host} was made for another address: ${err.cause.message}. Use the address it names, or make one for this address`;
  if (code === 'CERT_HAS_EXPIRED') return `the certificate of ${host} has expired; renew it on the server`;
  if (!/^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_\w+|CERT_\w+)$/.test(code)) return null;
  return args.ca ? `the certificate of ${host} is not the one in ${args.ca}. It may have been replaced: download it again (project > Run after a deploy)`
    : `this computer does not trust the certificate of ${host} (${code}). Download it in the app (project > Run after a deploy) and pass it with --ca <file>`;
}

/**
 * Starts this script again with one more trusted certificate. Node reads them from the environment only, and only when it starts.
 * Ends with the exit code of the second one.
 */
async function trusting(file) {
  let pem = '';
  try { pem = readFileSync(file, 'utf8'); } catch (err) { fail(`--ca: ${err.message}`); }
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) fail(`--ca: ${file} is not a certificate in PEM format`);
  const before = process.env.NODE_EXTRA_CA_CERTS;
  let folder;
  if (before) {
    // One that was set up for the whole computer, such as a company's, stays trusted.
    try { pem += `\n${readFileSync(before, 'utf8')}`; } catch { /* Node warns about it by itself */ }
    folder = mkdtempSync(path.join(tmpdir(), 'vr-ci-'));
    file = path.join(folder, 'ca.pem');
    writeFileSync(file, pem);
  }
  const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, NODE_EXTRA_CA_CERTS: path.resolve(file), VR_CI_TRUSTS: '1' } });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  const code = await new Promise((resolve) => { child.once('error', () => resolve(2)); child.once('exit', (c, sig) => resolve(c ?? 128 + (constants.signals[sig] ?? 0))); });
  if (folder) rmSync(folder, { recursive: true, force: true });
  process.exit(code);
}

/** How long a server that cannot be reached is waited for, such as during its restart. */
const PATIENCE_MS = Number(process.env.VR_RETRY_SECONDS ?? 120) * 1000;

/** `again`: the request can be repeated without doing anything twice. */
async function api(method, path, body, { again = method === 'GET', headers = {} } = {}) {
  const until = Date.now() + PATIENCE_MS;
  for (let pause = 1000; ; pause = Math.min(pause * 2, 15_000)) {
    try {
      return await once(method, path, body, headers);
    } catch (err) {
      if (!again || !err.passing || Date.now() + pause > until) throw err;
      console.log(`${err.message}; trying again in ${pause / 1000} s`);
      await new Promise((r) => setTimeout(r, pause));
    }
  }
}

async function once(method, path, body, headers) {
  const passing = (message) => Object.assign(new Error(`${method} ${path}: ${message}`), { passing: true });
  const res = await fetch(url + path, {
    signal: AbortSignal.timeout(60_000),
    method,
    headers: {
      ...headers,
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch((err) => {
    const why = certificateProblem(err);
    throw why ? new Error(why) : passing(err.cause?.message || err.message);
  });
  const text = await res.text().catch((err) => { throw passing(err.message); });
  // What a proxy says while the server behind it is away.
  if ([502, 503, 504].includes(res.status)) throw passing(`HTTP ${res.status}`);
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const detail = data?.message ?? data?.error ?? `HTTP ${res.status}`;
    throw new Error(`${method} ${path}: ${detail}`);
  }
  return data;
}

if (!url || !args.project || !args.env) {
  fail('usage: vr-ci.mjs --url <server> --project <name> --env <environment> [--tags a,b] [--timeout seconds] [--commit sha] [--branch name] [--repository owner/name] [--git] [--ca file] [--retry-failed n] [--base-url address] [--no-wait]');
}

if (!URL.canParse(url)) fail(`--url needs an address that starts with http:// or https:// (got "${url}")`);
if (args.ca === true) fail('--ca needs a file, such as vr-certificate.pem');
if (args.ca && !process.env.VR_CI_TRUSTS) await trusting(args.ca);
if (args['base-url'] === true) fail('--base-url needs an address, such as https://pr-12.preview.example.com');
const retries = args['retry-failed'] === undefined ? 0 : Number(args['retry-failed']);
if (!Number.isInteger(retries) || retries < 0) fail('--retry-failed needs a whole number, such as 1');
if (retries && args['no-wait']) fail('--retry-failed has to wait for the result, so it cannot be used with --no-wait');

try {
  const projects = await api('GET', '/api/projects');
  const project = projects.find((p) => p.name === args.project);
  if (!project) fail(`no project named "${args.project}"`);

  const body = { environment: args.env };
  if (typeof args['base-url'] === 'string') body.baseUrl = args['base-url'];
  if (typeof args.tags === 'string') body.tags = args.tags.split(',').map((t) => t.trim()).filter(Boolean);
  const git = gitContext(process.env);
  if (git) body.git = { ...git, baseCommits: baseCommits(git, project.settings.defaultBranch ?? 'main') };
  const started = await api('POST', `/api/projects/${project.id}/runs`, body, { again: true, headers: { 'Idempotency-Key': randomUUID() } });
  console.log(`started run ${started.id} (${started.items} item(s)) on ${body.baseUrl ?? args.env}${git?.commit ? ` for ${git.commit.slice(0, 12)}` : ''}`);
  if (args['no-wait']) {
    // Without a commit status nobody would ever learn the result.
    if (!started.reportsStatus) fail('--no-wait needs a server with GITHUB_TOKEN set, plus a repository and a commit; the run was started but its result will not be reported');
    console.log(`the result will be reported on the commit; details: ${url}/#/runs?id=${started.id}`);
    process.exit(0);
  }

  const deadline = Date.now() + timeoutMs;
  let run, result;
  for (let left = retries; ; left--) {
    for (;;) {
      run = await api('GET', `/api/runs/${started.id}`);
      if (run.status === 'completed' || run.status === 'cancelled') break;
      if (Date.now() > deadline) fail(`run ${started.id} did not finish within ${timeoutMs / 1000}s`);
      await new Promise((r) => setTimeout(r, 3000));
    }
    // The server decides, over the whole run. An older server has no verdict route: that is an error, never a pass.
    result = await api('GET', `/api/runs/${started.id}/verdict`);
    const unsettled = result.captureCounts.unstable ?? 0;
    if (left <= 0 || run.status !== 'completed' || (!result.failedItems.length && !unsettled)) break;
    // What was unstable may all be set aside; the server then has nothing to repeat, and the result stands.
    const again = await api('POST', `/api/runs/${started.id}/retry`, {}).catch((err) => { console.log(`not repeated: ${err.message}`); return null; });
    if (!again) break;
    console.log(`repeating ${again.items} scenario run(s) that failed or were unstable`);
  }
  const total = Object.values(result.captureCounts).reduce((a, b) => a + b, 0);
  console.log(`run ${started.id} ${run.status}: ${total} capture(s)`);
  for (const [status, n] of Object.entries(result.captureCounts)) console.log(`  ${status.padEnd(18)} ${n}`);
  for (const c of result.changes ?? []) {
    console.log(`  ${(c.severity ?? 'changed').padEnd(18)} ${c.scenario} / ${c.key} [${c.viewport}] ${c.summary ?? `${Number(c.mismatchPct ?? 0).toFixed(2)}% of the image`}`);
  }
  for (const p of result.passedOnRetry ?? []) console.log(`  passed on retry ${p.retry}: ${p.scenario} [${p.viewport}]`);
  for (const a of result.setAside ?? []) console.log(`  set aside until ${a.until}: ${a.scenario} / ${a.key} [${a.viewport}] ${a.status}, does not count (${a.reason})`);
  // Failures with one cause take one line. An older server does not name causes.
  const grouped = new Set();
  const label = (i) => `${i.scenario} [${i.viewport}]`;
  for (const c of result.causes ?? []) {
    c.items.forEach((i) => grouped.add(label(i)));
    console.log(`  ${c.items.length} scenario runs failed: ${c.text}`);
    console.log(`    ${c.items.slice(0, 5).map(label).join(', ')}${c.items.length > 5 ? ` and ${c.items.length - 5} more` : ''}`);
  }
  for (const i of result.failedItems.filter((x) => !grouped.has(label(x)))) console.log(`  ${i.status}: ${label(i)} ${i.error ?? ''}`);
  for (const m of result.missingReferences ?? []) console.log(`  not captured: ${m.scenario} / ${m.key} [${m.viewport}]`);
  if (result.missingReferences?.length) console.log('  If these pages were removed on purpose, retire them on the run page (details link below).');
  console.log(`verdict: ${result.verdict}${result.reasons.length ? ` (${result.reasons.join('; ')})` : ''}`);
  console.log(`details: ${url}/#/runs?id=${started.id}`);
  process.exit(result.verdict === 'pass' ? 0 : result.verdict === 'fail' ? 1 : 2);
} catch (err) {
  fail(err.message);
}
