import { createDecipheriv } from 'node:crypto';
import { config } from './config.js';

/** Format written by the dashboard: base64(iv[12] + tag[16] + ciphertext), AES-256-GCM. */
export function decrypt(blob: string): string {
  const raw = Buffer.from(blob, 'base64');
  const d = createDecipheriv('aes-256-gcm', config.secretsKey, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}
