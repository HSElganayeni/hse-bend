import { config } from './config.js';
import { E } from './errors.js';

// Plain addresses only: no comments, quotes, groups or lists that mail software could read
// as a different recipient. Domain: letters, digits, hyphens (IDN domains in punycode form).
const EMAIL_RE =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

export function cleanEmail(v: unknown): string {
  if (typeof v !== 'string') throw E.validation('Email is required');
  const email = v.trim().toLowerCase();
  if (email.length > 254 || email.split('@')[0]!.length > 64 || !EMAIL_RE.test(email)) throw E.validation('Unable to validate email address: invalid format');
  return email;
}

export function cleanPassword(v: unknown, min = config.minPasswordLength): string {
  if (typeof v !== 'string' || !v) throw E.validation('Password is required');
  if (v.length < min) throw E.weakPassword(min);
  if (v.length > 128) throw E.validation('Password is too long (max 128 characters)');
  return v;
}

/** User metadata: plain JSON object, size-limited. */
export function cleanMetadata(v: unknown): Record<string, unknown> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw E.validation('Metadata must be a JSON object');
  if (JSON.stringify(v).length > 8_192) throw E.validation('Metadata is too large (max 8KB)');
  return v as Record<string, unknown>;
}

export function obj(body: unknown): Record<string, unknown> {
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}
