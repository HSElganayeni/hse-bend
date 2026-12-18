// Checks tokens for one project environment (shared by storage, realtime, functions; copy with
// scripts/sync-shared.sh). HS256 with the environment's secret (API keys, older tokens) or ES256 with
// one of its published keys, read from Auth's /.well-known/jwks.json through the gateway (cached,
// read again when a token names a key that isn't known yet). Nothing else is accepted.
import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

export interface TokenEnv {
  id: string;
  path: string; // '' or '/p/<ref>'
  keyVersion: number;
  jwtSecret: string;
}

const GATEWAY = (process.env.GATEWAY_INTERNAL_URL ?? 'http://gateway:8080').replace(/\/$/, '');
const sets = new Map<string, JWTVerifyGetKey>(); // by environment + key version (a key reset starts over)
const secrets = new Map<string, Uint8Array>();

function published(env: TokenEnv): JWTVerifyGetKey {
  const k = `${env.id}:${env.keyVersion}`;
  let s = sets.get(k);
  if (!s) {
    s = createRemoteJWKSet(new URL(`${GATEWAY}${env.path}/auth/v1/.well-known/jwks.json`), {
      cacheMaxAge: 10 * 60_000,
      cooldownDuration: 5_000, // an unknown key: read again, at most every 5 s
      timeoutDuration: 5_000,
    });
    sets.set(k, s);
  }
  return s;
}

/** The token's claims, or an error (bad signature, expired, unknown key, other algorithm). */
export async function verifyToken(token: string, env: TokenEnv): Promise<JWTPayload> {
  let secret = secrets.get(env.jwtSecret);
  if (!secret) secrets.set(env.jwtSecret, (secret = new TextEncoder().encode(env.jwtSecret)));
  const { payload } = await jwtVerify(token, async (h, t) => (h.alg === 'ES256' ? published(env)(h, t) : secret!), {
    algorithms: ['HS256', 'ES256'],
  });
  return payload;
}

