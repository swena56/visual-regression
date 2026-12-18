import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, SecretsUnavailableError } from '../src/server/security/secrets.js';

const original = process.env.SECRET_KEY;
beforeEach(() => { process.env.SECRET_KEY = 'test-secret-key-0123456789'; });
afterEach(() => { process.env.SECRET_KEY = original; });

describe('credential encryption', () => {
  it('round-trips and never stores plaintext', () => {
    const c = encryptSecret('hunter2');
    expect(c).not.toContain('hunter2');
    expect(decryptSecret(c)).toBe('hunter2');
  });

  it('uses a fresh IV per value', () => {
    expect(encryptSecret('same')).not.toBe(encryptSecret('same'));
  });

  it('detects tampering', () => {
    const parts = encryptSecret('value').split(':');
    parts[3] = Buffer.from('forged!').toString('base64');
    expect(() => decryptSecret(parts.join(':'))).toThrow();
  });

  it('refuses to operate without a configured key', () => {
    delete process.env.SECRET_KEY;
    expect(() => encryptSecret('x')).toThrow(SecretsUnavailableError);
  });
});
