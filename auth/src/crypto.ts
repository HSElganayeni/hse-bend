import { hash as argonHash, verify as argonVerify } from '@node-rs/argon2';
import bcrypt from 'bcryptjs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

// Argon2id with OWASP-recommended parameters.
const ARGON = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

export function hashPassword(password: string): Promise<string> {
  return argonHash(password, ARGON);
}

/**
 * Verifies a password. Supports Argon2id (ours) and bcrypt (migrated from Supabase).
 * needsRehash = true when the stored hash is bcrypt, so we upgrade it to Argon2id on login.
 */
export async function verifyPassword(
  password: string,
  stored: string | null,
): Promise<{ ok: boolean; needsRehash: boolean }> {
  if (!stored) {
    await argonVerify(DUMMY_HASH, password).catch(() => false); // equalize timing
    return { ok: false, needsRehash: false };
  }
  try {
    if (stored.startsWith('$argon2')) {
      return { ok: await argonVerify(stored, password), needsRehash: false };
    }
    if (/^\$2[aby]\$/.test(stored)) {
      const ok = await bcrypt.compare(password, stored);
      return { ok, needsRehash: ok };
    }
  } catch {
    /* malformed hash → treat as failure */
  }
  return { ok: false, needsRehash: false };
}

/** A real Argon2id hash used to keep "unknown user" logins as slow as real ones. */
export const DUMMY_HASH = await hashPassword(randomBytes(16).toString('hex'));

/** 256-bit random token, URL-safe. */
export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------- Phase 5
import { createCipheriv, createDecipheriv, createHmac, randomInt } from 'node:crypto';
import { dataSecret, perEnv } from './env.js';

/** 6-digit numeric code (uniform, cryptographically random). */
export function randomCode(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/**
 * Keyed hash for short codes: a stolen database alone can't be used to
 * brute-force the 1,000,000 possible codes offline.
 */
export function codeHash(scope: string, code: string): string {
  return createHmac('sha256', dataSecret()).update(`${scope}:${code}`).digest('hex');
}

// AES-256-GCM for secrets stored in auth.settings (OAuth secrets, SMTP password).
const settingsKey = () => perEnv('settings', (e) => createHash('sha256').update(`hse-settings:${e.dataSecret}`).digest());

export function encryptSecret(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', settingsKey(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${data.toString('base64')}`;
}

export function decryptSecret(value: string): string {
  const [v, iv, tag, data] = value.split(':');
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('Unknown secret format');
  const d = createDecipheriv('aes-256-gcm', settingsKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

/** PKCE: verifier → S256 challenge (base64url, no padding). */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}
