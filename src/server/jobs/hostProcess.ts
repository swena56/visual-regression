import { fork, type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OWNER_FILE, ownerEnv, ownerTag } from './processTree.js';
import { proxyEnv } from './netProxy.js';
import { bubblewrapArgs, bwrapPath, sandboxLevel, type SandboxMode } from './sandbox.js';

/** Variables a script process inherits. Everything else, SECRET_KEY and DATABASE_URL above all, stays in the server. */
const INHERITED = /^(PATH|HOME|USERPROFILE|LANG|LC_\w+|TZ|FONTCONFIG_\w+|XDG_\w+|DISPLAY|DBUS_\w+|PUPPETEER_\w+|CHROMIUM_\w+|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|NO_PROXY|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|APPDATA|LOCALAPPDATA|PROGRAMFILES.*)$/i;
export function scriptEnvironment(env: NodeJS.ProcessEnv, tmp: string): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(env).filter(([k]) => INHERITED.test(k))), TMPDIR: tmp, TEMP: tmp, TMP: tmp };
}

const here = path.dirname(fileURLToPath(import.meta.url));
/** In development and tests this file is TypeScript, and so are the hosts: load them through tsx. */
const fromSource = import.meta.url.endsWith('.ts');
const loaderArgs = () => (fromSource ? ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href] : []);

/** A host stuck in an endless loop cannot notice that the server went away, so the server takes its hosts with it. */
const running = new Set<ChildProcess>();
process.on('exit', () => { for (const child of running) child.kill('SIGKILL'); });

export interface HostOptions { tmp: string; memoryMb: number; sandbox?: SandboxMode; scriptsDir?: string; chromiumPath?: string;
  /** Give the process no network but the proxy behind this file. Only in a sandbox. */
  proxySocket?: string }

/**
 * Starts a process for code written by users: none of the server's secrets, a memory limit, and where the system allows it
 * a sandbox. `sandboxed` tells whether process numbers inside are not those outside.
 */
export function startHost(name: 'scriptHost' | 'snippetHost', opts: HostOptions): { child: ChildProcess; sandboxed: boolean } {
  const sandboxed = sandboxLevel(opts.sandbox ?? 'off') === 'bubblewrap';
  const nodeArgs = [...loaderArgs(), `--max-old-space-size=${opts.memoryMb}`];
  writeFileSync(path.join(opts.tmp, OWNER_FILE), ownerTag());
  const child = fork(path.join(here, `${name}.${fromSource ? 'ts' : 'js'}`), [], {
    env: { ...scriptEnvironment(process.env, opts.tmp), ...ownerEnv(), ...(sandboxed && opts.proxySocket ? proxyEnv(opts.proxySocket) : {}) },
    ...(sandboxed ? { execPath: bwrapPath(), execArgv: [...bubblewrapArgs({ ...opts, ownNetwork: !!opts.proxySocket }), '--', process.execPath, ...nodeArgs] } : { execArgv: nodeArgs }),
    serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  running.add(child);
  const gone = () => running.delete(child);
  child.once('exit', gone);
  child.once('error', gone);
  // The API and heartbeats go first when the processor is busy. Lost on systems that do not allow it.
  if (child.pid) try { os.setPriority(child.pid, 5); } catch { /* it runs at normal priority */ }
  return { child, sandboxed };
}
