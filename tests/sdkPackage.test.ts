import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ensureSdkPackage, SDK_PACKAGE, SDK_PATH } from '../src/server/scripts/sdkPackage.js';

import { execFile } from 'node:child_process';

// Imports in a plain Node process, as the executor does in production, so Node resolves the bare specifier.
const nodeEval = (code: string) => new Promise<string>((resolve, reject) => {
  execFile(process.execPath, ['--input-type=module', '-e', code], (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout.trim())));
});

describe('SDK package in SCRIPTS_DIR', () => {
  it('lets scripts anywhere under SCRIPTS_DIR import the SDK by name, and keeps relative imports working', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'vr-sdk-'));
    await ensureSdkPackage(dir);
    await ensureSdkPackage(dir); // idempotent
    const pkg = JSON.parse(await readFile(path.join(dir, 'node_modules', '@visual-regression', 'sdk', 'package.json'), 'utf8'));
    expect(pkg.name).toBe(SDK_PACKAGE);

    await mkdir(path.join(dir, 'team', 'checkout'), { recursive: true });
    const byName = path.join(dir, 'team', 'checkout', 'by-name.mjs');
    await writeFile(byName, `import { defineScenario } from '${SDK_PACKAGE}';\nexport default defineScenario({ name: 'n', async run() {} });\nexport { defineScenario };\n`);
    let rel = path.relative(dir, SDK_PATH).split(path.sep).join('/');
    if (!rel.startsWith('.')) rel = `./${rel}`;
    const relative = path.join(dir, 'relative.mjs');
    await writeFile(relative, `import { defineScenario } from '${rel}';\nexport default defineScenario({ name: 'r', async run() {} });\n`);

    const out = await nodeEval(`
      const [a, b, direct] = await Promise.all([
        import(${JSON.stringify(pathToFileURL(byName).href)}),
        import(${JSON.stringify(pathToFileURL(relative).href)}),
        import(${JSON.stringify(pathToFileURL(SDK_PATH).href)}),
      ]);
      // Both resolve to the server's sdk/index.js: same source, same defaults.
      console.log(JSON.stringify({ a: a.default, b: b.default, same: a.defineScenario.toString() === direct.defineScenario.toString() }));
    `);
    expect(JSON.parse(out)).toEqual({
      a: { name: 'n', tags: [], viewports: ['desktop'] },
      b: { name: 'r', tags: [], viewports: ['desktop'] },
      same: true,
    });
  });
});
