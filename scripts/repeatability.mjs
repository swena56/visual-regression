#!/usr/bin/env node
// Release check: runs one project the same way N times in a row and confirms nothing changes.
//
//   node scripts/repeatability.mjs --url http://127.0.0.1:8765 --project "Demo Shop" --env demo [--runs 20] [--tags smoke]
//
// Every checkpoint must already have an approved reference. Each run must finish with every capture
// "passed": no visual changes, no unstable captures, no missing references and no failed scripts.
// Token: VR_TOKEN (editor role) when access control is on.
//
// Exit codes: 0 all runs identical, 1 at least one run had a change or failure, 2 usage or server error.

const args = {};
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (!a.startsWith('--')) continue;
  const next = process.argv[i + 1];
  if (next === undefined || next.startsWith('--')) args[a.slice(2)] = true;
  else { args[a.slice(2)] = next; i++; }
}
const url = String(args.url || process.env.VR_URL || '').replace(/\/$/, '');
const runs = Number(args.runs ?? 20);
const token = process.env.VR_TOKEN || '';
if (!url || !args.project || !args.env || !(runs > 0)) {
  console.error('usage: repeatability.mjs --url <server> --project <name> --env <environment> [--runs 20] [--tags a,b]');
  process.exit(2);
}

async function api(method, path, body) {
  const res = await fetch(url + path, {
    method,
    headers: {
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'X-Reviewer': 'repeatability-check',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${path}: ${data?.message ?? data?.error ?? `HTTP ${res.status}`}`);
  return data;
}

try {
  const project = (await api('GET', '/api/projects')).find((p) => p.name === args.project);
  if (!project) throw new Error(`no project named "${args.project}"`);
  const body = { environment: args.env };
  if (typeof args.tags === 'string') body.tags = args.tags.split(',').map((t) => t.trim()).filter(Boolean);

  const results = [];
  for (let n = 1; n <= runs; n++) {
    const started = await api('POST', `/api/projects/${project.id}/runs`, body);
    let run;
    for (;;) {
      run = await api('GET', `/api/runs/${started.id}`);
      if (run.status === 'completed' || run.status === 'cancelled') break;
      await new Promise((r) => setTimeout(r, 1500));
    }
    const captures = (await api('GET', `/api/captures?runId=${started.id}&limit=500`)).items;
    const counts = {};
    for (const c of captures) counts[c.status] = (counts[c.status] ?? 0) + 1;
    const failedItems = (run.items ?? []).filter((i) => i.status !== 'done').length;
    const changedPixels = captures.reduce((sum, c) => sum + (c.mismatch_pixels ?? 0), 0);
    const ok = run.status === 'completed' && failedItems === 0 && captures.length > 0 && captures.every((c) => c.status === 'passed');
    results.push({ ok });
    console.log(
      `run ${String(n).padStart(2)}/${runs} ${started.id} ${ok ? 'identical' : 'CHANGED'}: ` +
      `${captures.length} captures, ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(' ')}, ` +
      `changed px=${changedPixels}${failedItems ? `, failed items=${failedItems}` : ''}`,
    );
  }
  const bad = results.filter((r) => !r.ok).length;
  console.log(bad ? `${bad} of ${runs} runs were not identical` : `all ${runs} runs identical: zero visual changes, zero unstable captures`);
  process.exit(bad ? 1 : 0);
} catch (err) {
  console.error(`repeatability: ${err.message}`);
  process.exit(2);
}
