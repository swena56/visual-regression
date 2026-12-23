import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { createServer, type Server } from 'node:http';

/**
 * A minimal OpenID Connect provider for tests: discovery, a key set, and a token endpoint that checks the client
 * secret, the redirect URI and the PKCE verifier. `approve()` plays the user consenting on the provider's page.
 */
export class MockIdp {
  issuer = '';
  readonly clientId = 'vr-test-client';
  readonly clientSecret = 'vr-test-secret';
  private server?: Server;
  private readonly keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
  private readonly kid = randomBytes(4).toString('hex');
  private readonly codes = new Map<string, { nonce: string; challenge: string; redirect: string; claims: Record<string, unknown> }>();
  /** Overrides applied to the next ID token (to test rejection of bad tokens). */
  tamper: Record<string, unknown> = {};

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', this.issuer);
      const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (url.pathname === '/.well-known/openid-configuration') {
        return send(200, {
          issuer: this.issuer, authorization_endpoint: `${this.issuer}/authorize`, token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/jwks`,
        });
      }
      if (url.pathname === '/jwks') {
        return send(200, { keys: [{ ...this.keys.publicKey.export({ format: 'jwk' }), kid: this.kid, use: 'sig', alg: 'RS256' }] });
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        let raw = '';
        req.on('data', (c) => (raw += c));
        req.on('end', () => {
          const form = new URLSearchParams(raw);
          const basic = Buffer.from(String(req.headers.authorization ?? '').replace(/^Basic /, ''), 'base64').toString();
          if (basic !== `${this.clientId}:${this.clientSecret}`) return send(401, { error: 'invalid_client' });
          const grant = this.codes.get(form.get('code') ?? '');
          this.codes.delete(form.get('code') ?? '');
          if (!grant) return send(400, { error: 'invalid_grant', error_description: 'unknown or used code' });
          if (form.get('redirect_uri') !== grant.redirect) return send(400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
          const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
          if (challenge !== grant.challenge) return send(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
          const now = Math.floor(Date.now() / 1000);
          const claims = { iss: this.issuer, aud: this.clientId, iat: now, exp: now + 300, nonce: grant.nonce, ...grant.claims, ...this.tamper };
          this.tamper = {};
          return send(200, { id_token: this.sign(claims), access_token: 'unused', token_type: 'Bearer' });
        });
        return;
      }
      send(404, { error: 'not_found' });
    });
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    this.issuer = `http://127.0.0.1:${(this.server.address() as { port: number }).port}`;
  }

  /** The user signs in at the provider: returns the callback URL (path and query) the browser would be sent to. */
  approve(authorizeUrl: string, claims: Record<string, unknown>): string {
    const u = new URL(authorizeUrl);
    if (u.searchParams.get('client_id') !== this.clientId) throw new Error('wrong client_id');
    if (u.searchParams.get('code_challenge_method') !== 'S256') throw new Error('PKCE missing');
    const code = randomBytes(12).toString('base64url');
    const redirect = u.searchParams.get('redirect_uri')!;
    this.codes.set(code, { nonce: u.searchParams.get('nonce')!, challenge: u.searchParams.get('code_challenge')!, redirect, claims });
    const back = new URL(redirect);
    back.searchParams.set('code', code);
    back.searchParams.set('state', u.searchParams.get('state')!);
    return `${back.pathname}${back.search}`;
  }

  sign(claims: Record<string, unknown>): string {
    const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const data = `${enc({ alg: 'RS256', typ: 'JWT', kid: this.kid })}.${enc(claims)}`;
    return `${data}.${sign('sha256', Buffer.from(data), this.keys.privateKey).toString('base64url')}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.server?.close(() => r()) ?? r());
  }
}
