import { fork, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

/** Starts a process for code written by users: none of the server's secrets, and a memory limit. */
export function startHost(name: 'scriptHost' | 'snippetHost', opts: { tmp: string; memoryMb: number }): ChildProcess {
  const child = fork(path.join(here, `${name}.${fromSource ? 'ts' : 'js'}`), [], {
    env: scriptEnvironment(process.env, opts.tmp),
    execArgv: [...loaderArgs(), `--max-old-space-size=${opts.memoryMb}`],
    serialization: 'advanced',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  running.add(child);
  const gone = () => running.delete(child);
  child.once('exit', gone);
  child.once('error', gone);
  return child;
}
