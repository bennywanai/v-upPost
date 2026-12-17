import crypto from 'node:crypto';

const PREFIX = 'enc:v1:';

/**
 * AES-256-GCM for OAuth tokens at rest. The key is derived from ENCRYPTION_KEY
 * with SHA-256, so any sufficiently long random string works.
 */
export function createSecretBox(secret) {
  if (!secret) return null;
  const key = crypto.createHash('sha256').update(String(secret)).digest();
  return {
    encrypt(plain) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
    },
    decrypt(stored) {
      const buf = Buffer.from(stored.slice(PREFIX.length), 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      decipher.setAuthTag(buf.subarray(12, 28));
      return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
    },
  };
}

export const isEncrypted = (s) => typeof s === 'string' && s.startsWith(PREFIX);
