import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** The scenario SDK shipped with the server (sdk/index.js at the repository or image root). */
export const SDK_PATH = path.resolve(here, '../../../sdk/index.js');
/** The package name scripts import the SDK by. */
export const SDK_PACKAGE = '@visual-regression/sdk';

const ensured = new Map<string, Promise<void>>();

/**
 * Writes a small package into SCRIPTS_DIR/node_modules that re-exports the server's SDK by absolute URL, so
 * scripts can `import { defineScenario } from '@visual-regression/sdk'` wherever SCRIPTS_DIR lives. The
 * re-export points at the server's own sdk/index.js, so scripts always get the SDK version the server ships.
 * Rewritten when the server moves (for example a new image path); scripts that still use a relative path to
 * sdk/index.js keep working. Runs once per directory per process.
 */
export function ensureSdkPackage(scriptsDir: string): Promise<void> {
  const key = path.resolve(scriptsDir);
  let p = ensured.get(key);
  if (!p) {
    p = write(key).catch((err) => {
      ensured.delete(key);
      throw new Error(`could not install ${SDK_PACKAGE} in ${key}: ${(err as Error).message}`);
    });
    ensured.set(key, p);
  }
  return p;
}

async function write(scriptsDir: string): Promise<void> {
  const dir = path.join(scriptsDir, 'node_modules', ...SDK_PACKAGE.split('/'));
  await mkdir(dir, { recursive: true });
  const href = pathToFileURL(SDK_PATH).href;
  const files: Record<string, string> = {
    'package.json': `${JSON.stringify({
      name: SDK_PACKAGE, private: true, type: 'module', main: './index.js', types: './index.d.ts',
      description: 'Written by the visual regression server at startup; do not edit.',
    }, null, 2)}\n`,
    'index.js': `// Written by the visual regression server; re-exports its SDK.\nexport * from ${JSON.stringify(href)};\n`,
    'index.d.ts': `export * from ${JSON.stringify(SDK_PATH.split(path.sep).join('/'))};\n`,
  };
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    const current = await readFile(target, 'utf8').catch(() => null);
    if (current === content) continue;
    const tmp = `${target}.${process.pid}.tmp`;
    await writeFile(tmp, content);
    await rename(tmp, target);
  }
}
