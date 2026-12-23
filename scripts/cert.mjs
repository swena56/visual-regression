#!/usr/bin/env node
// Creates a self-signed certificate for local HTTPS: data/tls/cert.pem and data/tls/key.pem.
// Usage: npm run cert [-- --host my.lan.name] [--force]
// Then start the server with TLS_CERT_FILE=data/tls/cert.pem TLS_KEY_FILE=data/tls/key.pem.
// Browsers warn about self-signed certificates; use a real certificate for anything shared.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const force = args.includes('--force');
const hosts = ['localhost', '127.0.0.1'];
for (let i = 0; i < args.length; i++) if (args[i] === '--host' && args[i + 1]) hosts.push(args[++i]);

const dir = path.resolve(process.env.DATA_DIR ?? './data', 'tls');
const cert = path.join(dir, 'cert.pem');
const key = path.join(dir, 'key.pem');
if (!force && existsSync(cert) && existsSync(key)) {
  console.log(`certificate already exists in ${dir} (pass --force to replace it)`);
  printUsage();
  process.exit(0);
}

// openssl is on PATH on Linux and macOS; on Windows it ships with Git for Windows.
const candidates = [process.env.OPENSSL, 'openssl', 'C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe'].filter(Boolean);
const openssl = candidates.find((c) => {
  try { execFileSync(c, ['version'], { stdio: 'ignore' }); return true; } catch { return false; }
});
if (!openssl) {
  console.error('openssl was not found. Install it, or set OPENSSL to its path, then run this again.');
  process.exit(1);
}

mkdirSync(dir, { recursive: true });
const san = hosts.map((h) => (/^[\d.]+$|:/.test(h) ? `IP:${h}` : `DNS:${h}`)).join(',');
const conf = path.join(dir, 'openssl.cnf');
writeFileSync(conf, [
  '[req]', 'distinguished_name=dn', 'x509_extensions=ext', 'prompt=no',
  '[dn]', 'CN=Visual Regression (local)',
  '[ext]', `subjectAltName=${san}`, 'basicConstraints=critical,CA:FALSE', 'keyUsage=digitalSignature,keyEncipherment', 'extendedKeyUsage=serverAuth',
].join('\n'));
try {
  execFileSync(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '825',
    '-keyout', key, '-out', cert, '-config', conf], { stdio: 'inherit' });
} finally {
  rmSync(conf, { force: true });
}
console.log(`wrote ${cert} and ${key} for ${hosts.join(', ')}`);
printUsage();

function printUsage() {
  const rel = (p) => path.relative(process.cwd(), p).split(path.sep).join('/');
  console.log(`start with: TLS_CERT_FILE=${rel(cert)} TLS_KEY_FILE=${rel(key)} npm start`);
}
