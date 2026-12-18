import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

/**
 * Symmetric encryption for stored credentials (AES-256-GCM).
 *
 * The key comes from SECRET_KEY (at least 16 characters). Keep it out of the database and out of
 * backups of the database; without it stored credentials cannot be decrypted. Ciphertext format:
 * `v1:<iv>:<tag>:<data>` (base64). Each value uses a fresh random IV.
 */
export class SecretsUnavailableError extends Error {}

function key(): Buffer {
  const raw = process.env.SECRET_KEY;
  if (!raw || raw.length < 16) {
    throw new SecretsUnavailableError('SECRET_KEY must be set (16+ characters) to store credentials');
  }
  return createHash('sha256').update(raw, 'utf8').digest();
}

export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64'), tag.toString('base64'), data.toString('base64')].join(':');
}

export function decryptSecret(ciphertext: string): string {
  const [version, iv, tag, data] = ciphertext.split(':');
  if (version !== 'v1' || !iv || !tag || !data) throw new Error('unrecognised secret format');
  const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
}
