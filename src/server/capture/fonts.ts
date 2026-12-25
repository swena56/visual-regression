import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

/** A short mark of the fonts installed on this machine. Null where it cannot be told, such as without fontconfig. */
export function installedFonts(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('fc-list', ['--format', '%{family}|%{style}|%{fontversion}\n'], { timeout: 5000, maxBuffer: 16 * 1024 * 1024 }, (err, out) => {
      resolve(err || !out ? null : createHash('sha256').update(out.split('\n').sort().join('\n')).digest('hex').slice(0, 12));
    });
  });
}
