import http from 'node:http';
import net, { type Socket } from 'node:net';
import { hostAllowed } from '../services/executionPolicy.js';

/** Where a script process without a network of its own finds the proxy. Its network is empty, so the port is always free. */
export const PROXY_PORT = 3128;
export const PROXY_SOCKET = 'net.sock';

/** What a script process is told about its way out. Node's own `fetch` and `http` read these variables. */
export const proxyEnv = (socket: string): Record<string, string> => {
  const url = `http://127.0.0.1:${PROXY_PORT}`;
  return { VR_NET_SOCKET: socket, NODE_USE_ENV_PROXY: '1', HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, NO_PROXY: '', no_proxy: '' };
};

const HOP = ['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade'];

/**
 * The only way out of a sandbox with an empty network. Lives in the worker, outside the sandbox, and listens on a file in the
 * scenario's folder. Until `allow` is called, nothing gets through.
 */
export class NetProxy {
  private hosts: string[] = [];
  private readonly told = new Set<string>();
  private readonly sockets = new Set<Socket>();
  private readonly server: http.Server;
  onBlocked: (host: string) => void = () => undefined;

  constructor(readonly socketPath: string) {
    this.server = http.createServer({ requestTimeout: 0, headersTimeout: 0 }, (req, res) => this.forward(req, res));
    this.server.on('connect', (req, client: Socket, head: Buffer) => this.tunnel(req, client, head));
    this.server.on('connection', (s) => this.track(s));
    this.server.on('clientError', (_err, s) => s.destroy());
    this.server.on('error', () => undefined);
    this.server.listen(socketPath);
    this.server.unref();
  }

  allow(hosts: string[]): void { this.hosts = hosts; }

  close(): void {
    this.server.close();
    for (const s of this.sockets) s.destroy();
  }

  private track(s: Socket): void {
    this.sockets.add(s);
    s.setNoDelay(true);
    s.on('error', () => s.destroy());
    s.once('close', () => this.sockets.delete(s));
  }

  /**
   * Tells about hosts the script itself was refused. What the page was refused is in its list of requests already, and Chromium
   * also calls home by itself, which nobody needs to hear about.
   */
  private permits(host: string, req: http.IncomingMessage): boolean {
    if (hostAllowed(host, this.hosts)) return true;
    if (!/Chrome\//.test(req.headers['user-agent'] ?? '') && !this.told.has(host) && this.told.size < 50) { this.told.add(host); this.onBlocked(host); }
    return false;
  }

  /** Plain HTTP: the request names the full address. */
  private forward(req: http.IncomingMessage, res: http.ServerResponse): void {
    let url: URL;
    try { url = new URL(req.url ?? ''); } catch { req.socket.destroy(); return; }
    // Cut off rather than answered: an answer of ours could be captured as if it were the page.
    if (url.protocol !== 'http:' || !this.permits(url.hostname, req)) { req.socket.destroy(); return; }
    const drop = new Set([...HOP, ...String(req.headers.connection ?? '').toLowerCase().split(',').map((x) => x.trim())]);
    const headers: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) if (!drop.has(req.rawHeaders[i].toLowerCase())) headers.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
    const out = http.request({ host: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || 80, method: req.method, path: url.pathname + url.search, headers, agent: false }, (answer) => {
      const back: string[] = [];
      for (let i = 0; i < answer.rawHeaders.length; i += 2) if (!HOP.includes(answer.rawHeaders[i].toLowerCase())) back.push(answer.rawHeaders[i], answer.rawHeaders[i + 1]);
      res.writeHead(answer.statusCode ?? 502, answer.statusMessage, back);
      answer.on('error', () => res.destroy());
      answer.pipe(res);
    });
    out.on('socket', (s) => this.track(s));
    out.on('error', () => (res.headersSent ? res.destroy() : req.socket.destroy()));
    res.on('close', () => out.destroy());
    req.on('error', () => out.destroy());
    req.pipe(out);
  }

  /** HTTPS and web sockets: a connection to a named host, passed on unread. */
  private tunnel(req: http.IncomingMessage, client: Socket, head: Buffer): void {
    const m = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(req.url ?? '');
    if (!m || !this.permits(m[1], req)) { client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); return; }
    const out = net.connect({ host: m[1].replace(/^\[|\]$/g, ''), port: Number(m[2]) });
    this.track(out);
    let open = false;
    out.once('connect', () => {
      open = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) out.write(head);
      out.pipe(client);
      client.pipe(out);
    });
    out.once('error', () => (open ? client.destroy() : client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n')));
    out.once('close', () => { if (open) client.destroy(); });
    client.once('close', () => out.destroy());
  }
}
