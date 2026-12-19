// HSE - BEnd — keys of a project environment (docs/TECHNICAL.md). Shared file: every service has an
// identical copy in src/ (scripts/sync-shared.sh copies it; tests/run.sh checks they match).
//
// The first environment (the install's own database) uses JWT_SECRET and the keys in .env, as before.
// Every other environment gets its own token-signing secret, derived from JWT_SECRET and the
// environment's id: a token or key made for one environment is refused by every other one.
// Nothing secret is stored for it; the services that hold JWT_SECRET derive the same value.
// "Reset keys" (dashboard) raises the environment's key version: a new token secret, so every old
// key and token is refused. Saved secrets (settings, function secrets) are encrypted with the
// environment's data secret, which never changes, so they stay readable.
import { createHash, createHmac } from 'node:crypto';

export interface EnvKeyInput {
  id: string;
  ref: string;
  isDefault: boolean;
  createdAt: Date | string;
  /** raised by "Reset keys" (0 = never reset) */
  keyVersion?: number;
}

/** The environment's data secret: for encrypting what it stores. Never changes (keys can be reset). */
export function envDataSecret(masterSecret: string, env: EnvKeyInput): string {
  if (env.isDefault) return masterSecret;
  return createHmac('sha256', masterSecret).update(`hse-env-jwt:${env.id}`).digest('hex');
}

/** The environment's token-signing secret (64 hex characters, like JWT_SECRET). */
export function envJwtSecret(masterSecret: string, env: EnvKeyInput): string {
  const v = env.keyVersion ?? 0;
  if (env.isDefault || v === 0) return envDataSecret(masterSecret, env);
  return createHmac('sha256', masterSecret).update(`hse-env-jwt:${env.id}:v${v}`).digest('hex');
}

const b64 = (v: string | Buffer) => Buffer.from(v).toString('base64url');

/** HS256 token, same claims as scripts/generate-secrets.sh plus the environment's ref. */
export function signHs256(secret: string, payload: Record<string, unknown>): string {
  const head = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64(JSON.stringify(payload));
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

/**
 * The anon / service_role keys of a (non-default) environment. Always the same for the same
 * environment (issued at its creation time, valid 10 years like Supabase keys).
 */
export function envApiKey(masterSecret: string, env: EnvKeyInput, role: 'anon' | 'service_role'): string {
  const iat = Math.floor(new Date(env.createdAt).getTime() / 1000);
  return signHs256(envJwtSecret(masterSecret, env), {
    role,
    iss: 'hse-stack',
    ref: env.ref,
    iat,
    exp: iat + 10 * 365 * 24 * 3600,
  });
}

/** sha256 hex of a key (lets the messaging service recognise a service key without holding it). */
export const keyHash = (key: string) => createHash('sha256').update(key).digest('hex');

/**
 * Start of every ES256 signing key's id (auth/src/signing.ts): the environment it was made for and
 * its key version. Keys with another start are never trusted: ones from before a key reset, and ones
 * that came along in a copy of another environment's database (import, restore).
 */
export const signingKidPrefix = (env: { id: string; keyVersion?: number }) => `${env.id.slice(0, 8)}-v${env.keyVersion ?? 0}-`;

/** Path that addresses an environment through the gateway ('' = the API root). */
export const envPath = (env: { ref: string; isDefault: boolean }) => (env.isDefault ? '' : `/p/${env.ref}`);

export const REF_RE = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;
