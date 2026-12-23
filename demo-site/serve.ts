/**
 * Deterministic demo storefront used by the examples and the end-to-end tests.
 *
 *   DEMO_PORT     listen port (default 4040)
 *   DEMO_HOST     listen address (default 127.0.0.1; use 0.0.0.0 so a Docker container can reach it
 *                 at http://host.docker.internal:4040)
 *   DEMO_VARIANT  "1" (default) or "2". Variant 2 changes the banner text on the product list:
 *                 an intentional visual regression for demonstrating review.
 *
 * Login is a plain form that sets a session cookie; /account redirects anonymous visitors.
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const port = Number(process.env.DEMO_PORT ?? 4040);
const host = process.env.DEMO_HOST ?? '127.0.0.1';
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'application/javascript', '.svg': 'image/svg+xml',
};

const hasSession = (cookie: string | undefined) => /(^|;\s*)demo_session=ok/.test(cookie ?? '');

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const variant = process.env.DEMO_VARIANT === '2' ? '2' : '1';

  if (req.method === 'POST' && url.pathname === '/login') {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (body.includes('password=demo-password')) {
      res.writeHead(302, { Location: '/account', 'Set-Cookie': 'demo_session=ok; Path=/; HttpOnly' });
    } else {
      res.writeHead(302, { Location: '/login' });
    }
    return res.end();
  }
  if (url.pathname === '/logout') {
    res.writeHead(302, { Location: '/', 'Set-Cookie': 'demo_session=; Path=/; Max-Age=0' });
    return res.end();
  }
  if (url.pathname === '/account' && !hasSession(req.headers.cookie)) {
    res.writeHead(302, { Location: '/login' });
    return res.end();
  }

  let file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  if (url.pathname === '/login') file = 'login.html';
  if (url.pathname === '/account') file = 'account.html';
  const full = path.normalize(path.join(root, file));
  if (!full.startsWith(root)) {
    res.writeHead(400);
    return res.end();
  }
  try {
    let body: Buffer | string = await readFile(full);
    if (file === 'index.html') {
      const banner = variant === '2' ? 'Spring sale: 20% off selected items' : 'Free shipping on orders over $30';
      body = body.toString('utf8').replace('{{BANNER}}', banner).replace('{{VARIANT}}', variant);
      if (variant === '2') body = body.replace('</body>', '<script>window.__demoVariant=2</script></body>');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  }
});

server.listen(port, host, () => {
  console.log(`demo shop listening on http://${host}:${port} (variant ${process.env.DEMO_VARIANT === '2' ? 2 : 1})`);
});
