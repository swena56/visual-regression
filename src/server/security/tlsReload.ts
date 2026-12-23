import { readFile, stat } from 'node:fs/promises';
import { createSecureContext } from 'node:tls';

export interface ReloadableServer { setSecureContext(options: { cert: Buffer; key: Buffer }): void }

export interface CertificateWatcher {
  /** Re-reads both files now and applies them if valid. Resolves true if the server got the pair, false if not. */
  reload(): Promise<boolean>;
  stop(): void;
}

/**
 * Keeps an HTTPS server's certificate current after renewal (certbot, cert-manager, a copied file) without a
 * restart. The files are checked every `intervalMs` (polling works across Docker bind mounts and symlink swaps,
 * where file-change events are unreliable) and whenever `reload()` is called, for example on SIGHUP.
 * A new pair is applied only if it parses and the key matches the certificate; otherwise the server keeps the
 * pair it has and the problem is logged, so a half-written renewal never takes HTTPS down.
 */
export function watchCertificates(
  server: ReloadableServer,
  files: { certFile: string; keyFile: string },
  opts: { intervalMs?: number; log?: (msg: string) => void } = {},
): CertificateWatcher {
  const log = opts.log ?? (() => undefined);
  let last = '';
  let busy: Promise<boolean> | null = null;

  const signature = async () => {
    const [c, k] = await Promise.all([stat(files.certFile), stat(files.keyFile)]);
    return `${c.mtimeMs}:${c.size}:${k.mtimeMs}:${k.size}`;
  };
  // Remember what is being served now, so the first check does not reload needlessly.
  const ready = signature().then((s) => { last = s; }, () => undefined);

  const check = async (force: boolean): Promise<boolean> => {
    await ready;
    let sig: string;
    try {
      sig = await signature();
    } catch (err) {
      log(`TLS certificate check failed: ${(err as Error).message}`);
      return false;
    }
    if (!force && sig === last) return false;
    try {
      const [cert, key] = await Promise.all([readFile(files.certFile), readFile(files.keyFile)]);
      createSecureContext({ cert, key }); // throws on unparsable files or a key that does not match
      server.setSecureContext({ cert, key });
      last = sig;
      log('TLS certificate reloaded');
      return true;
    } catch (err) {
      // Leave `last` alone so the next check tries again (a renewal may still be writing the second file).
      log(`TLS certificate not reloaded, keeping the current one: ${(err as Error).message}`);
      return false;
    }
  };
  const run = (force: boolean) => {
    busy ??= check(force).finally(() => { busy = null; });
    return busy;
  };

  const timer = setInterval(() => void run(false), opts.intervalMs ?? 60_000);
  timer.unref();
  return { reload: () => run(true), stop: () => clearInterval(timer) };
}
