// tsc only emits TypeScript output. Copy non-TS runtime assets (SQL migrations) next to it.
import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await mkdir(path.join(root, 'dist/server/db'), { recursive: true });
await cp(path.join(root, 'src/server/db/migrations'), path.join(root, 'dist/server/db/migrations'), { recursive: true });
console.log('copied SQL migrations to dist/server/db/migrations');
