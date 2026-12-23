import { describe, expect, it } from 'vitest';
import { CurlParseError, parseCurl, tokenizeShell } from '../src/server/capture/curl.js';

describe('cURL session import', () => {
  it('reads Chrome "Copy as cURL (bash)" with a -b cookie option', () => {
    const cmd = `curl 'https://app.example.com/account?token=abc' \\
  -H 'accept: text/html' \\
  -b 'session=s3cr3t; theme=dark; _ga=GA1.2.3' \\
  -H 'authorization: Bearer xyz' \\
  -H 'user-agent: Mozilla/5.0'`;
    const p = parseCurl(cmd);
    expect(p.url).toBe('https://app.example.com/account');
    expect(p.cookies).toEqual([
      { name: 'session', value: 's3cr3t' }, { name: 'theme', value: 'dark' }, { name: '_ga', value: 'GA1.2.3' },
    ]);
    expect(p.otherHeaders).toEqual(['accept', 'authorization', 'user-agent']);
  });

  it('reads a Cookie header, ANSI-C quoting, and --url', () => {
    const p = parseCurl(`curl --compressed -H $'Cookie: a=1; b=x\\'y' --url "https://h.test/"`);
    expect(p.url).toBe('https://h.test/');
    expect(p.cookies).toEqual([{ name: 'a', value: '1' }, { name: 'b', value: "x'y" }]);
  });

  it('reads Chrome "Copy as cURL (cmd)" caret escaping', () => {
    const cmd = 'curl ^"https://h.test/dash^" ^\n  -H ^"cookie: sid=42; x=a^&b^" ^\n  --compressed';
    const p = parseCurl(cmd);
    expect(p.url).toBe('https://h.test/dash');
    expect(p.cookies).toEqual([{ name: 'sid', value: '42' }, { name: 'x', value: 'a&b' }]);
  });

  it('reads PowerShell backtick continuations', () => {
    const p = parseCurl('curl.exe "http://localhost:3000/" `\n -H "Cookie: k=v"');
    expect(p.cookies).toEqual([{ name: 'k', value: 'v' }]);
  });

  it('keeps the last value of a repeated cookie', () => {
    const p = parseCurl(`curl https://h.test -H 'Cookie: a=1' -b 'a=2'`);
    expect(p.cookies).toEqual([{ name: 'a', value: '2' }]);
  });

  it('rejects input that is not a usable cURL command', () => {
    expect(() => parseCurl('wget https://h.test')).toThrow(CurlParseError);
    expect(() => parseCurl(`curl https://h.test -H 'accept: */*'`)).toThrow(/no cookies/);
    expect(() => parseCurl(`curl -b 'a=1'`)).toThrow(/no URL/);
    expect(() => parseCurl(`curl file:///etc/passwd -b 'a=1'`)).toThrow(/http or https/);
    expect(() => parseCurl(`curl https://h.test -b cookies.txt`)).toThrow(/file name/);
    expect(() => parseCurl(`curl 'https://h.test`)).toThrow(/unterminated/);
  });

  it('tokenizes quotes and escapes like a shell', () => {
    expect(tokenizeShell(`a 'b c' "d \\"e\\"" f\\ g`)).toEqual(['a', 'b c', 'd "e"', 'f g']);
  });
});
