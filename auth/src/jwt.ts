import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { config } from './config.js';
import type { UserRow } from './users.js';

import { apiUrl, perEnv } from './env.js';
import { publicKey, signingKey } from './signing.js';

// Per project environment (docs/TECHNICAL.md): its own signing secret and address.
const key = () => perEnv('jwt', (e) => new TextEncoder().encode(e.jwtSecret));
const issuer = () => `${apiUrl()}/auth/v1`;

/** Supabase-compatible access token. */
export interface Amr {
  method: string;
  timestamp: number;
}

export async function signAccessToken(
  user: UserRow,
  sessionId: string,
  aal: 'aal1' | 'aal2' = 'aal1',
  amr: Amr[] = [],
): Promise<{ token: string; expiresAt: number }> {
  const now = Math.floor(Date.now() / 1000);
  const expiresAt = now + config.jwtExpiry;
  const sk = await signingKey(); // ES256 (signing.ts); HS256 until the first key is ready
  const token = await new SignJWT({
    role: user.role,
    email: user.email,
    session_id: sessionId,
    app_metadata: user.raw_app_meta_data,
    user_metadata: user.raw_user_meta_data,
    aal,
    amr: amr.length ? amr : [{ method: 'password', timestamp: now }],
    is_anonymous: false,
  })
    .setProtectedHeader(sk ? { alg: 'ES256', typ: 'JWT', kid: sk.kid } : { alg: 'HS256', typ: 'JWT' })
    .setSubject(user.id)
    .setAudience(user.aud)
    .setIssuer(issuer())
    .setIssuedAt(now)
    .setExpirationTime(expiresAt)
    .sign(sk ? sk.key : key());
  return { token, expiresAt };
}

/**
 * Verifies signature + expiry. HS256 (API keys, older tokens) with the environment's secret, ES256 with
 * one of its published keys; nothing else (blocks "alg: none" and key-confusion tricks).
 */
export async function verifyJwt(token: string): Promise<JWTPayload> {
  const { payload } = await jwtVerify(token, async (h) => (h.alg === 'ES256' ? publicKey(h.kid) : key()), {
    algorithms: ['HS256', 'ES256'],
  });
  return payload;
}
