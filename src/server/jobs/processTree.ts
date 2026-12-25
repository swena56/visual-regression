import { readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/*
 * Reads /proc, so on other systems than Linux nothing is measured, limited or cleaned up here.
 */

const TICKS_PER_S = 100;
interface Proc { pid: number; ppid: number; cpuMs: number; started: string }

function readProc(pid: number): Proc | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'latin1');
    // The name is in parentheses and may contain anything, spaces and parentheses included.
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pid, ppid: Number(f[1]), cpuMs: ((Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14])) * 1000) / TICKS_PER_S, started: f[19] };
  } catch { return null; }
}
function allProcesses(): Proc[] {
  if (process.platform !== 'linux') return [];
  return readdirSync('/proc').filter((d) => /^\d+$/.test(d)).map((d) => readProc(Number(d))).filter((p) => p !== null);
}

/** Memory of one process. Shared pages count in part, so the processes of a browser add up to what they really use. */
function memoryKb(pid: number): number {
  try { return Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, 'latin1'))?.[1] ?? 0); } catch { return 0; }
}

function descendants(root: number, all: Proc[]): Proc[] {
  const children = new Map<number, Proc[]>();
  for (const p of all) children.set(p.ppid, [...(children.get(p.ppid) ?? []), p]);
  const out = all.filter((p) => p.pid === root);
  for (let i = 0; i < out.length; i++) out.push(...(children.get(out[i].pid) ?? []));
  return out;
}

export interface Usage { peakMemoryMb: number; cpuMs: number }

/** Watches a process and everything it started. `onLimit` is called once, with the reason, when they use too much. */
export function watchResources(pid: number | undefined, limits: { memoryMb: number; cpuSeconds: number }, onLimit: (why: string) => void, everyMs = 1000): { stop(): Usage | null } {
  if (!pid || process.platform !== 'linux') return { stop: () => null };
  const usage: Usage = { peakMemoryMb: 0, cpuMs: 0 };
  /** The last known CPU time of each process, so that of finished ones still counts. */
  const cpu = new Map<number, number>();
  let told = false;
  const sample = () => {
    const tree = descendants(pid, allProcesses());
    if (!tree.length) return;
    for (const p of tree) cpu.set(p.pid, Math.max(cpu.get(p.pid) ?? 0, p.cpuMs));
    const memory = tree.reduce((n, p) => n + memoryKb(p.pid), 0) / 1024;
    usage.peakMemoryMb = Math.max(usage.peakMemoryMb, Math.round(memory));
    usage.cpuMs = [...cpu.values()].reduce((a, b) => a + b, 0);
    if (told) return;
    const why = limits.memoryMb > 0 && memory > limits.memoryMb ? `the scenario and its browser used more than ${limits.memoryMb} MB of memory (RUN_MEMORY_MB)`
      : limits.cpuSeconds > 0 && usage.cpuMs > limits.cpuSeconds * 1000 ? `the scenario and its browser used more than ${limits.cpuSeconds} s of processor time (RUN_CPU_SECONDS)` : null;
    if (why) { told = true; onLimit(why); }
  };
  const timer = setInterval(sample, everyMs);
  timer.unref();
  return { stop: () => { clearInterval(timer); sample(); return usage; } };
}

// ---------- What a killed server leaves behind ----------

const OWNER = 'VR_OWNER';
/** Identifies this server process. The start time tells it from a later process with the same number. */
export const ownerTag = (): string => `${process.pid}:${readProc(process.pid)?.started ?? '0'}:${pidNamespace()}`;
const pidNamespace = () => { try { return readlinkSync('/proc/self/ns/pid'); } catch { return '-'; } };
export const ownerEnv = (): Record<string, string> => ({ [OWNER]: ownerTag() });

/** True only when the owner certainly is gone. A tag from another container cannot be checked from here. */
function ownerGone(tag: string): boolean {
  const [pid, started, ns] = tag.split(':', 2).concat(tag.split(':').slice(2).join(':'));
  if (ns !== pidNamespace()) return false;
  return readProc(Number(pid))?.started !== started;
}

/**
 * Ends browsers and script processes whose server was killed before it could do so, and deletes their temporary folders.
 * Only processes that carry the mark of a server that no longer runs are touched. Returns how many of each.
 */
export function reapOrphans(): { processes: number; folders: number } {
  const done = { processes: 0, folders: 0 };
  if (process.platform !== 'linux') return done;
  for (const p of allProcesses()) {
    if (p.pid === process.pid) continue;
    let tag: string | undefined;
    try { tag = readFileSync(`/proc/${p.pid}/environ`, 'latin1').split('\0').find((v) => v.startsWith(`${OWNER}=`))?.slice(OWNER.length + 1); } catch { continue; }
    if (!tag || !ownerGone(tag)) continue;
    try { process.kill(p.pid, 'SIGKILL'); done.processes++; } catch { /* ended meanwhile */ }
  }
  for (const name of readdirSync(os.tmpdir()).filter((n) => /^vr-(run|step)-/.test(n))) {
    const dir = path.join(os.tmpdir(), name);
    try {
      const tag = readFileSync(path.join(dir, OWNER_FILE), 'utf8');
      if (statSync(dir).isDirectory() && ownerGone(tag)) { rmSync(dir, { recursive: true, force: true }); done.folders++; }
    } catch { /* not marked, so not known to be ours */ }
  }
  return done;
}
export const OWNER_FILE = '.vr-owner';
