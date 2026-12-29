import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { AfterDeploy } from '../../shared/afterDeploy.js';
import type { Config } from '../config.js';

const RUNNER_PATH = path.resolve('scripts/vr-ci.mjs');

/**
 * The certificate another machine has to trust before it can connect: the one in this server's file that vouches for itself.
 * Null when there is none, because the machine then knows who issued it or somebody else has to hand it out.
 * Written out again from what was parsed, so nothing else in the file, such as a key, gets into the answer.
 */
export async function certificateToTrust(config: Pick<Config, 'tlsCertFile'>): Promise<string | null> {
  if (!config.tlsCertFile) return null;
  const pem = await readFile(config.tlsCertFile, 'utf8').catch(() => '');
  for (const [block] of pem.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)) {
    try {
      const cert = new X509Certificate(block);
      if (cert.checkIssued(cert)) return cert.toString();
    } catch { /* not one we can offer */ }
  }
  return null;
}

/** What a machine that deploys the site needs to start runs here. Nothing in it is secret or belongs to a project. */
export function registerAfterDeployRoutes(app: FastifyInstance, { config }: { config: Config }): void {
  app.get('/api/ci', async (): Promise<AfterDeploy> => ({ url: config.publicUrl ?? null, certificate: !!(await certificateToTrust(config)) }));

  // From this server, so that the runner always understands its answers.
  app.get('/api/ci/runner', async (_req, reply) => reply.type('text/javascript; charset=utf-8')
    .header('Content-Disposition', 'attachment; filename="vr-ci.mjs"').send(await readFile(RUNNER_PATH)));

  app.get('/api/ci/certificate', async (_req, reply) => {
    const pem = await certificateToTrust(config);
    if (!pem) return reply.code(404).send({ error: 'not_found', message: 'this server has no certificate of its own making, so there is none to trust' });
    return reply.type('application/x-pem-file').header('Content-Disposition', 'attachment; filename="vr-certificate.pem"').send(pem);
  });
}
