import { config, openAccessProblem } from './config.js';
import { createPool, migrate } from './db/index.js';
import { ArtifactStore } from './storage/artifacts.js';
import { buildApp } from './app.js';
import { startBackground } from './background.js';
import { reapOrphans } from './jobs/processTree.js';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { RecorderManager } from './recorder/session.js';
import { backupDirProblem } from './services/maintenance.js';
import { backfillCaptureDimensions } from './services/dimensions.js';
import { watchCertificates } from './security/tlsReload.js';
import type { Server as HttpsServer } from 'node:https';

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

async function main(): Promise<void> {
  await mkdir(config.scriptsDir, { recursive: true });
  const db = createPool(config.databaseUrl);
  const applied = await migrate(db);
  if (applied.length) log(`applied migrations: ${applied.join(', ')}`);

  const tokens = await db.query('SELECT 1 FROM api_tokens WHERE revoked_at IS NULL LIMIT 1');
  const open = openAccessProblem(config, !!config.oidc || !!tokens.rowCount);
  if (open) throw new Error(open);
  const backups = await backupDirProblem(config);
  if (backups) throw new Error(`refusing to start: ${backups}`);

  const store = new ArtifactStore(config.dataDir);
  await store.init();
  // Older captures may lack width/height; fill them in without delaying startup.
  void backfillCaptureDimensions(db, store)
    .then((n) => { if (n) log(`recorded image size for ${n} older capture(s)`); })
    .catch((err) => log(`image size backfill failed: ${(err as Error).message}`));

  const recorder = new RecorderManager(config.recorderMaxSessions);
  const https = await loadTls();
  const app = await buildApp({ db, store, config, recorder }, { logger: false, https });
  // Without a worker here, the recorder still starts browsers, which a killed server leaves running.
  const stopBackground = config.workerEnabled ? await startBackground({ db, store, config, log }) : (reapOrphans(), async () => undefined);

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
    await recorder.closeAll();
    await stopBackground();
    // Ending the pool waits for connections in use, which an interrupted backup still holds.
    await Promise.race([db.end(), new Promise((r) => setTimeout(r, 1000))]);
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

/** Reads the TLS certificate and key when they are configured. */
async function loadTls(): Promise<{ key: Buffer; cert: Buffer } | undefined> {
  const { tlsCertFile, tlsKeyFile } = config;
  if (!tlsCertFile || !tlsKeyFile) return undefined;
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
  console.error((err as Error).message.startsWith('refusing to start') ? (err as Error).message : err);
  process.exit(1);
});
