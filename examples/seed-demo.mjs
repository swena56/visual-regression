// Creates the "Demo Shop" project, its environment, and example scenario through the public API.
// Usage: node examples/seed-demo.mjs   (server on API_URL, default http://127.0.0.1:8080)
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const api = process.env.API_URL ?? 'http://127.0.0.1:8080';
const scriptsDir = path.resolve(process.env.SCRIPTS_DIR ?? path.join(repo, 'data', 'scripts'));
const demoUrl = process.env.DEMO_URL ?? 'http://127.0.0.1:4040';

async function call(method, route, body) {
  const res = await fetch(`${api}${route}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-reviewer': 'seed-script' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${text}`);
  return data;
}

// 1. Script file: copy the example into SCRIPTS_DIR, pointing its SDK import at the real location.
await mkdir(scriptsDir, { recursive: true });
const sdkRel = path.relative(scriptsDir, path.join(repo, 'sdk', 'index.js')).split(path.sep).join('/');
const source = await readFile(path.join(here, 'scripts', 'demo-shop.mjs'), 'utf8');
await writeFile(path.join(scriptsDir, 'demo-shop.mjs'), source.replaceAll('__SDK__', sdkRel.startsWith('.') ? sdkRel : `./${sdkRel}`));

// 2. Project (idempotent by name).
const projects = await call('GET', '/api/projects');
let project = projects.find((p) => p.name === 'Demo Shop');
if (!project) {
  project = await call('POST', '/api/projects', {
    name: 'Demo Shop',
    settings: {
      environments: { demo: { baseUrl: demoUrl } },
      timezone: 'UTC',
      locale: 'en-US',
      frozenTime: '2026-01-01T00:00:00.000Z',
      randomSeed: 42,
      comparison: { colorThreshold: 0.1, includeAntialiasing: false, maxMismatchPct: 0 },
      stability: { frames: 3, settleMs: 150, maxAttempts: 3, maxFramePairDiffPct: 0, colorThreshold: 0.1 },
    },
  });
}

// 3. Scenario (idempotent by script path).
const full = await call('GET', `/api/projects/${project.id}`);
if (!full.scenarios.some((s) => s.script_path === 'demo-shop.mjs')) {
  await call('POST', `/api/projects/${project.id}/scenarios`, {
    name: 'Demo shop: browse and sign in',
    scriptPath: 'demo-shop.mjs',
    tags: ['smoke'],
    viewports: ['desktop', 'mobile'],
  });
}
console.log(`Seeded project "${project.name}" (${project.id}) with environment "demo" -> ${demoUrl}`);
