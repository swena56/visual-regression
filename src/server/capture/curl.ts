/**
 * Reads a pasted cURL command (for example from the browser's "Copy as cURL") and extracts what a
 * signed-in browser session needs: the request URL and its cookies. Handles bash quoting
 * ('...', "...", $'...'), backslash, caret (cmd.exe) and backtick (PowerShell) line continuations,
 * `-H 'Cookie: ...'`, `-b` / `--cookie`, and `--url`.
 *
 * Other headers are reported but not replayed: Chromium would send extra headers to every origin
 * the page contacts, which would leak tokens to third parties.
 */
export interface ParsedCurl {
  /** Origin and path of the request (no query string or fragment). */
  url: string;
  cookies: { name: string; value: string }[];
  /** Header names present in the command other than Cookie (lower-case), for display only. */
  otherHeaders: string[];
}

export class CurlParseError extends Error {}

export function tokenizeShell(input: string): string[] {
  // Join line continuations: "\" (bash), "^" (cmd.exe), "`" (PowerShell) at end of line.
  let src = input.replace(/[\\^`]\r?\n/g, ' ').replace(/\r?\n/g, ' ');
  // cmd.exe ("Copy as cURL (cmd)") escapes with a caret, including the quotes themselves: ^"value^".
  if (/\^"/.test(src)) src = src.replace(/\^(.)/g, '$1');
  const out: string[] = [];
  let cur = '';
  let has = false;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      if (has) { out.push(cur); cur = ''; has = false; }
      i++;
    } else if (ch === "'" ) {
      const end = src.indexOf("'", i + 1);
      if (end < 0) throw new CurlParseError('unterminated single quote');
      cur += src.slice(i + 1, end); has = true; i = end + 1;
    } else if (ch === '$' && src[i + 1] === "'") {
      // ANSI-C quoting, as Chrome emits for values containing special characters.
      i += 2; has = true;
      while (i < src.length && src[i] !== "'") {
        if (src[i] === '\\' && i + 1 < src.length) {
          const n = src[i + 1];
          const map: Record<string, string> = { n: '\n', t: '\t', r: '\r', '\\': '\\', "'": "'", '"': '"' };
          if (n === 'x' && /^[0-9a-fA-F]{2}$/.test(src.slice(i + 2, i + 4))) { cur += String.fromCharCode(parseInt(src.slice(i + 2, i + 4), 16)); i += 4; continue; }
          if (n === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) { cur += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16)); i += 6; continue; }
          cur += map[n] ?? n; i += 2;
        } else { cur += src[i]; i++; }
      }
      if (i >= src.length) throw new CurlParseError('unterminated quote');
      i++;
    } else if (ch === '"') {
      i++; has = true;
      while (i < src.length && src[i] !== '"') {
        // Inside double quotes a backslash escapes only " \ $ and `.
        if (src[i] === '\\' && /["\\$`]/.test(src[i + 1] ?? '')) { cur += src[i + 1]; i += 2; }
        else { cur += src[i]; i++; }
      }
      if (i >= src.length) throw new CurlParseError('unterminated double quote');
      i++;
    } else if (ch === '\\' && i + 1 < src.length) {
      cur += src[i + 1]; has = true; i += 2;
    } else {
      cur += ch; has = true; i++;
    }
  }
  if (has) out.push(cur);
  return out;
}

function parseCookieString(s: string): { name: string; value: string }[] {
  return s.split(';').map((part) => part.trim()).filter(Boolean).flatMap((part) => {
    const eq = part.indexOf('=');
    if (eq <= 0) return [];
    return [{ name: part.slice(0, eq).trim(), value: part.slice(eq + 1).trim() }];
  });
}

/** Options that take a value, so their argument is not mistaken for the URL. */
const WITH_VALUE = new Set([
  '-H', '--header', '-b', '--cookie', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii',
  '-X', '--request', '-A', '--user-agent', '-e', '--referer', '-u', '--user', '-o', '--output', '-F', '--form',
  '--url', '-x', '--proxy', '-m', '--max-time', '--connect-timeout', '-c', '--cookie-jar', '-w', '--write-out',
  '-T', '--upload-file', '--cert', '--key', '--cacert', '-E', '--resolve', '--retry',
]);

export function parseCurl(input: string): ParsedCurl {
  const tokens = tokenizeShell(input.trim());
  const first = tokens.shift();
  if (!first || !/^curl(\.exe)?$/i.test(first.split(/[\\/]/).pop() ?? '')) {
    throw new CurlParseError('paste a command that starts with curl');
  }
  let url = '';
  const cookies: { name: string; value: string }[] = [];
  const otherHeaders = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const [flag, inline] = t.startsWith('--') && t.includes('=') ? [t.slice(0, t.indexOf('=')), t.slice(t.indexOf('=') + 1)] : [t, undefined];
    if (WITH_VALUE.has(flag)) {
      const value = inline ?? tokens[++i];
      if (value === undefined) throw new CurlParseError(`${flag} is missing its value`);
      if (flag === '-H' || flag === '--header') {
        const colon = value.indexOf(':');
        if (colon <= 0) continue;
        const name = value.slice(0, colon).trim().toLowerCase();
        const v = value.slice(colon + 1).trim();
        if (name === 'cookie') cookies.push(...parseCookieString(v));
        else otherHeaders.add(name);
      } else if (flag === '-b' || flag === '--cookie') {
        // A value without "=" is a cookie file name, which cannot be read here.
        if (!value.includes('=')) throw new CurlParseError('-b with a file name is not supported; paste the cookie values instead');
        cookies.push(...parseCookieString(value));
      } else if (flag === '--url') {
        url = value;
      }
    } else if (!t.startsWith('-') && !url) {
      url = t;
    }
  }
  if (!url) throw new CurlParseError('no URL found in the command');
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new CurlParseError(`not a valid URL: ${url.slice(0, 200)}`); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new CurlParseError('the URL must use http or https');
  // Last value wins for a repeated cookie name, as in a browser's Cookie header.
  const byName = new Map(cookies.map((c) => [c.name, c]));
  if (byName.size === 0) throw new CurlParseError('the command has no cookies (no Cookie header and no -b option)');
  // Query strings and fragments can carry tokens; only the origin and path are kept.
  return { url: parsed.origin + parsed.pathname, cookies: [...byName.values()], otherHeaders: [...otherHeaders].sort() };
}
