import { describe, expect, it } from 'vitest';
import { mapStrings, redactor, scrubText } from '../src/server/security/redact.js';

describe('taking credentials out of diagnostics', () => {
  it.each([
    ['GET https://user:pw@host/a failed', 'GET https://[redacted]@host/a failed'],
    ['https://h/cb?code=abc123&state=ok#access_token=zzz', 'https://h/cb?code=[redacted]&state=ok#access_token=[redacted]'],
    ['https://s3/x?X-Amz-Signature=deadbeef&size=2', 'https://s3/x?X-Amz-Signature=[redacted]&size=2'],
    ['Authorization: Bearer abcdefgh.12345', 'Authorization: Bearer [redacted]'],
    ['got eyJhbGciOi.eyJzdWIi.c2ln back', 'got [redacted] back'],
    ['{"password":"a\\"b","name":"Ann"}', '{"password":[redacted],"name":"Ann"}'],
    ['api_key=12345, retry', 'api_key=[redacted], retry'],
  ])('%s', (from, to) => { expect(scrubText(from)).toBe(to); });

  it('leaves ordinary messages alone', () => {
    for (const s of ['TypeError: token is not a function', 'GET https://h/products?page=2&sort=price 404', 'Password field not found', 'Basic layout']) expect(scrubText(s)).toBe(s);
  });

  it('finds a known secret inside nested values, quotes included', () => {
    expect(mapStrings({ a: ['x p"w!d y', 3], b: null }, redactor(['p"w!d']))).toEqual({ a: ['x [secret] y', 3], b: null });
  });
});
