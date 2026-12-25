import { Worker } from 'node:worker_threads';
import { PROXY_PORT } from './netProxy.js';

/**
 * Inside the sandbox: passes connections to 127.0.0.1 on to the proxy's file, because browsers cannot use a file as a proxy.
 * In a thread of its own, so that a script busy with something else does not hold up its page.
 */
export function startForwarding(socket: string): Promise<void> {
  const code = `
    const net = require('node:net'); const { workerData: w, parentPort } = require('node:worker_threads');
    net.createServer({ allowHalfOpen: true, noDelay: true }, (c) => {
      const u = net.connect({ path: w.socket, allowHalfOpen: true });
      c.on('error', () => u.destroy()); u.on('error', () => c.destroy());
      c.on('close', () => u.destroy()); u.on('close', () => c.destroy());
      c.pipe(u); u.pipe(c);
    }).listen(w.port, '127.0.0.1', () => parentPort.postMessage('ready'));`;
  return new Promise((resolve, reject) => {
    const worker = new Worker(code, { eval: true, execArgv: [], workerData: { socket, port: PROXY_PORT } });
    worker.once('message', () => { worker.unref(); resolve(); });
    worker.once('error', reject);
  });
}
