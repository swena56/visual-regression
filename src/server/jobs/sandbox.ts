import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export type SandboxMode = 'auto' | 'required' | 'off';
/** What really protects the server from its scripts: a namespace of their own, or only a process without its secrets. */
export type SandboxLevel = 'bubblewrap' | 'process';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ro = (...paths: string[]) => paths.flatMap((p) => ['--ro-bind-try', p, p]);
const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
const inside = (dir: string, p: string) => p === dir || p.startsWith(`${dir}${path.sep}`);

/** What programs need from /etc. The rest of it stays out: a server may keep keys there. */
const ETC = ['alternatives', 'chromium', 'chromium.d', 'fonts', 'group', 'hosts', 'ld.so.cache', 'ld.so.conf', 'ld.so.conf.d', 'localtime',
  'nsswitch.conf', 'passwd', 'pki', 'resolv.conf', 'ssl', 'ca-certificates', 'timezone', 'gai.conf', 'host.conf', 'mime.types'];

export interface SandboxPaths { tmp: string; scriptsDir?: string; chromiumPath?: string;
  /** An empty network instead of this machine's. */
  ownNetwork?: boolean }

/**
 * Arguments for bubblewrap. A script sees the system's programs, this application's code, the script folder (all read-only)
 * and its own temporary folder. Not there at all: .env, the images, backups, certificates, the user's home, and other
 * processes, whose environment would otherwise give away SECRET_KEY. Everything started inside ends with it, browsers included.
 * The network is shared, unless the project limits it: then there is only a proxy that knows the list (netProxy.ts).
 */
export function bubblewrapArgs({ tmp, scriptsDir, chromiumPath, ownNetwork }: SandboxPaths): string[] {
  const nodeRoot = path.dirname(path.dirname(real(process.execPath)));
  const home = os.homedir();
  const browsers = process.env.PUPPETEER_CACHE_DIR || path.join(home, '.cache', 'puppeteer');
  const chromium = chromiumPath && !inside('/usr', real(chromiumPath)) ? [path.dirname(real(chromiumPath))] : [];
  return [
    '--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try', ...(ownNetwork ? ['--unshare-net'] : []),
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/dev/shm', '--tmpfs', '/tmp', '--tmpfs', home,
    ...ro('/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/opt/google'),
    ...ro(...ETC.map((f) => `/etc/${f}`)), ...ro(real('/etc/resolv.conf')),
    ...(nodeRoot === '/usr' ? [] : ro(nodeRoot)), ...ro(browsers, ...chromium),
    ...ro(...['node_modules', 'dist', 'src', 'sdk', 'package.json', 'tsconfig.server.json'].flatMap((p) => [path.join(app, p), real(path.join(app, p))])),
    // Fonts installed for this user are part of how pages look.
    ...ro(...['.fonts', '.local/share/fonts', '.config/fontconfig'].map((p) => path.join(home, p)), '/var/cache/fontconfig'),
    ...(scriptsDir ? ro(scriptsDir) : []),
    '--bind', tmp, tmp, '--chdir', tmp,
  ];
}

export const bwrapPath = (): string | undefined => ['/usr/bin/bwrap', '/bin/bwrap', '/usr/local/bin/bwrap'].find((p) => existsSync(p));

let works: { ok: boolean; why: string } | undefined;
/** Whether bubblewrap can make a sandbox here. Containers often do not allow it (docs/EXECUTION.md says how to). */
export function bubblewrapWorks(): { ok: boolean; why: string } {
  if (works) return works;
  const bwrap = bwrapPath();
  if (process.platform !== 'linux' || !bwrap) return (works = { ok: false, why: 'bubblewrap (bwrap) is not installed' });
  try {
    execFileSync(bwrap, ['--unshare-pid', '--unshare-ipc', '--unshare-net', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', 'true'], { timeout: 10_000, stdio: ['ignore', 'ignore', 'pipe'] });
    return (works = { ok: true, why: '' });
  } catch (err) {
    return (works = { ok: false, why: `bubblewrap cannot make a sandbox here: ${String((err as { stderr?: Buffer }).stderr ?? (err as Error).message).trim().slice(0, 300)}` });
  }
}

export function sandboxLevel(mode: SandboxMode): SandboxLevel {
  if (mode === 'off') return 'process';
  const b = bubblewrapWorks();
  if (!b.ok && mode === 'required') throw new Error(`refusing to run scripts: SCRIPT_SANDBOX=required, but ${b.why}`);
  return b.ok ? 'bubblewrap' : 'process';
}
