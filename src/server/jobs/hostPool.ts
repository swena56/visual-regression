import type { ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config.js';
import { startHost } from './hostProcess.js';
import { NetProxy, PROXY_SOCKET } from './netProxy.js';
import type { FromHost, ToHost } from './protocol.js';
import { sandboxLevel } from './sandbox.js';

/**
 * How a scenario reaches the network. `open`: as this machine does. `proxied`: only through a proxy that knows the project's
 * list, which covers the script's own code too. `rules`: the list is enforced by the browser alone, where no sandbox works.
 */
export type NetworkMode = 'open' | 'proxied' | 'rules';
type HostConfig = Pick<Config, 'scriptMemoryMb' | 'scriptSandbox' | 'scriptsDir' | 'chromiumPath' | 'workerConcurrency' | 'warmBrowserMinutes'>;

export function networkMode(config: Pick<Config, 'scriptSandbox'>, allowedHosts: string[] | null): NetworkMode {
  if (!allowedHosts) return 'open';
  return sandboxLevel(config.scriptSandbox) === 'bubblewrap' ? 'proxied' : 'rules';
}

/** One script process with its folder, browser and way to the network. For one scenario, then thrown away. */
export class ScriptProcess {
  readonly tmp = mkdtempSync(path.join(os.tmpdir(), 'vr-run-'));
  readonly child: ChildProcess;
  readonly sandboxed: boolean;
  readonly exited: Promise<void>;
  readonly proxy: NetProxy | null;
  /** Started before its scenario was known. */
  warm = false;
  alive = true;
  private browserPid: number | undefined;

  constructor(config: HostConfig, readonly mode: NetworkMode) {
    this.proxy = mode === 'proxied' ? new NetProxy(path.join(this.tmp, PROXY_SOCKET)) : null;
    const { child, sandboxed } = startHost('scriptHost', {
      tmp: this.tmp, memoryMb: config.scriptMemoryMb, sandbox: config.scriptSandbox, scriptsDir: config.scriptsDir, chromiumPath: config.chromiumPath, proxySocket: this.proxy?.socketPath,
    });
    this.child = child;
    this.sandboxed = sandboxed;
    this.exited = new Promise<void>((resolve) => {
      const gone = () => { this.alive = false; resolve(); };
      child.once('exit', gone);
      child.once('error', gone);
    });
    // Inside a sandbox the browser's number means another process out here. It ends with the sandbox.
    child.on('message', (m: FromHost) => { if (m.type === 'browser' && !sandboxed) this.browserPid = m.pid; });
  }

  send(m: ToHost): void { if (this.child.connected) this.child.send(m, () => undefined); }

  /** Ends the process and its browser, and removes their folder. A finished process gets `graceMs` to exit by itself. */
  async dispose(graceMs = 0): Promise<void> {
    const gone = !this.alive || await Promise.race([this.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), graceMs))]);
    if (!gone) this.child.kill('SIGKILL');
    // The browser leads its own process group on Linux and macOS, so its helpers go with it. Usually it is gone already.
    if (this.browserPid) try { process.kill(process.platform === 'win32' ? this.browserPid : -this.browserPid, 'SIGKILL'); } catch { /* already gone */ }
    await this.exited;
    this.proxy?.close();
    await rm(this.tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

/** Memory that must be free before a browser is started that nobody asked for yet. */
const SPARE_NEEDS_BYTES = 1024 ** 3;

/**
 * Keeps one script process with an open browser ready for the next scenario. It has run nothing and is used once, so
 * scenarios share as little as before. The point is only to have the starting done in advance.
 */
export class HostPool {
  private spare: ScriptProcess | null = null;
  private expiry: NodeJS.Timeout | undefined;
  private busy = 0;
  private closed = false;
  private readonly keepMs: number;
  /** With a processor to spare the next one starts while a scenario runs. Otherwise that would slow the scenario down. */
  private readonly early: boolean;
  /** Fewer processors than scenarios at once: starting two browsers side by side takes both longer than one after the other. */
  private readonly inTurn: boolean;
  private lastTurn: Promise<void> = Promise.resolve();

  constructor(private readonly config: HostConfig) {
    this.keepMs = config.warmBrowserMinutes * 60_000;
    this.early = os.availableParallelism() > config.workerConcurrency;
    this.inTurn = os.availableParallelism() < config.workerConcurrency;
  }

  /** Waits until this scenario may start its process and browser. Call the result once they run, or when they never will. */
  async turn(signal: AbortSignal): Promise<() => void> {
    if (!this.inTurn) return () => undefined;
    const before = this.lastTurn;
    let pass!: () => void;
    const mine = new Promise<void>((r) => { pass = r; });
    this.lastTurn = before.then(() => mine);
    const cancelled = new Promise<void>((r) => { signal.addEventListener('abort', () => r(), { once: true }); });
    await Promise.race([before, cancelled]);
    return pass;
  }

  take(mode: NetworkMode): ScriptProcess {
    const s = this.spare;
    if (s?.alive && s.mode === mode) this.forget();
    const p = s?.alive && s.mode === mode ? s : new ScriptProcess(this.config, mode);
    // Counted only now: when the process cannot be started, nobody gives it back.
    this.busy++;
    if (this.early) this.refill(mode);
    return p;
  }

  /** The scenario is over and its process is gone. */
  release(mode: NetworkMode): void {
    this.busy--;
    if (this.busy === 0) this.refill(mode);
  }

  async close(): Promise<void> {
    this.closed = true;
    const s = this.spare;
    this.forget();
    await s?.dispose();
  }

  private forget(): void { clearTimeout(this.expiry); this.spare = null; }

  private refill(mode: NetworkMode): void {
    // With `rules` the browser is started for one list of hosts, so it cannot be prepared.
    if (this.closed || this.keepMs === 0 || mode === 'rules') return;
    if (this.spare?.alive && this.spare.mode === mode) return;
    void this.spare?.dispose();
    this.forget();
    if (os.freemem() < SPARE_NEEDS_BYTES) return;
    try {
      const p = this.spare = new ScriptProcess(this.config, mode);
      p.warm = true;
      p.send({ type: 'prepare', chromiumPath: this.config.chromiumPath });
      void p.exited.then(() => { if (this.spare === p) { this.forget(); void p.dispose(); } });
      // Not for ever: an update of the browser or its fonts has to reach the next scenario.
      this.expiry = setTimeout(() => { if (this.spare === p) { this.forget(); void p.dispose(); } }, this.keepMs);
      this.expiry.unref();
    } catch { /* the next scenario starts its own process and reports the problem */ }
  }
}
