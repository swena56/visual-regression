#!/usr/bin/env node
// Runs a command-line tool from src/server/cli: with tsx from the TypeScript source during development,
// or from the compiled dist/server/cli/*.js where dev dependencies are not installed (the Docker image).
//
//   node scripts/run-cli.mjs <backup|restore|retention|token|verify> [args...]
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [tool, ...args] = process.argv.slice(2);
const TOOLS = ['backup', 'restore', 'retention', 'token', 'verify'];
if (!TOOLS.includes(tool)) {
  console.error(`usage: run-cli.mjs <${TOOLS.join('|')}> [args...]`);
  process.exit(2);
}

const source = path.join(root, 'src', 'server', 'cli', `${tool}.ts`);
const compiled = path.join(root, 'dist', 'server', 'cli', `${tool}.js`);
const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');

let cmd;
if (existsSync(tsxCli) && existsSync(source)) cmd = [tsxCli, source];
else if (existsSync(compiled)) cmd = [compiled];
else {
  console.error(`cannot find ${tool}: install dev dependencies (npm install) or build first (npm run build)`);
  process.exit(2);
}

const child = spawn(process.execPath, [...cmd, ...args], { stdio: 'inherit', cwd: process.cwd() });
child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
