import { config } from './config.js';
import { createPool, migrate } from './db/index.js';
import { ArtifactStore } from './storage/artifacts.js';
import { buildApp } from './app.js';
import { JobWorker } from './jobs/worker.js';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { RecorderManager } from './recorder/session.js';
import { startScheduler } from './services/schedules.js';
import { backfillCaptureDimensions } from './services/dimensions.js';
import { watchCertificates } from './security/tlsReload.js';
import type { Server as HttpsServer } from 'node:https';

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

async function main(): Promise<void> {
  await mkdir(config.scriptsDir, { recursive: true });
  const db = createPool(config.databaseUrl);
  const applied = await migrate(db);
  if (applied.length) log(`applied migrations: ${applied.join(', ')}`);

  const store = new ArtifactStore(config.dataDir);
  await store.init();
  // Older captures may lack width/height; fill them in without delaying startup.
  void backfillCaptureDimensions(db, store)
    .then((n) => { if (n) log(`recorded image size for ${n} older capture(s)`); })
    .catch((err) => log(`image size backfill failed: ${(err as Error).message}`));

  const recorder = new RecorderManager(Number(process.env.RECORDER_MAX_SESSIONS ?? 2));
  const https = await loadTls();
  const app = await buildApp({ db, store, config, recorder }, { logger: false, https });
  const worker = new JobWorker({ db, store, config, log });
  if (config.workerEnabled) await worker.start();
  const stopScheduler = config.workerEnabled ? startScheduler(db, { browserKey: config.browserKey, log }) : () => undefined;

  await app.listen({ host: config.host, port: config.port });
  const scheme = https ? 'https' : 'http';
  log(`visual regression API listening on ${scheme}://${config.host}:${config.port} (worker ${config.workerEnabled ? 'on' : 'off'})`);
  const redirect = https && config.httpRedirectPort ? startRedirect(config.httpRedirectPort) : null;
  // Renewed certificates are picked up within TLS_RELOAD_SECONDS (default 60), or at once on SIGHUP.
  const certWatcher = https && config.tlsCertFile && config.tlsKeyFile
    ? watchCertificates(app.server as unknown as HttpsServer, { certFile: config.tlsCertFile, keyFile: config.tlsKeyFile },
      { intervalMs: config.tlsReloadSeconds * 1000, log })
    : null;
  if (certWatcher && process.platform !== 'win32') process.on('SIGHUP', () => void certWatcher.reload());

  const shutdown = async () => {
    log('shutting down: stopping new claims');
    await app.close();
    redirect?.close();
    certWatcher?.stop();
    stopScheduler();
    await recorder.closeAll();
    await worker.stop();
    await db.end();
    process.exit(0);
  };
  const onSignal = () => {
    shutdown().catch((err) => {
      console.error('shutdown failed', err);
      process.exit(1);
    });
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
}

/** Reads the TLS certificate and key when both are configured. One without the other is a configuration error. */
async function loadTls(): Promise<{ key: Buffer; cert: Buffer } | undefined> {
  const { tlsCertFile, tlsKeyFile } = config;
  if (!tlsCertFile && !tlsKeyFile) return undefined;
  if (!tlsCertFile || !tlsKeyFile) throw new Error('set both TLS_CERT_FILE and TLS_KEY_FILE to serve HTTPS');
  const [cert, key] = await Promise.all([readFile(tlsCertFile), readFile(tlsKeyFile)]);
  return { cert, key };
}

/** Plain-HTTP listener that sends every request to the same path on the HTTPS port. */
function startRedirect(port: number): Server {
  const server = createServer((req, res) => {
    const host = (req.headers.host ?? config.host).replace(/:\d+$/, '');
    res.writeHead(308, { Location: `https://${host}:${config.port}${req.url ?? '/'}` });
    res.end();
  });
  server.listen(port, config.host, () => log(`redirecting http://${config.host}:${port} to HTTPS`));
  return server;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
