import { createHash } from 'node:crypto';
import { verifyToken } from './tokens.js';
import { projects } from './db.js';

export type Role = 'anon' | 'authenticated' | 'service_role';
export interface Auth {
  role: Role;
  claims: Record<string, unknown>;
  claimsJson: string;
  key: string; // same key = same database context (used to group row checks)
  exp: number | null;
}

const ROLES = new Set<string>(['anon', 'authenticated', 'service_role']);

/**
 * HS256 (API keys, older tokens) or ES256 (Auth's published keys), nothing else (tokens.ts: blocks
 * "alg: none" and key-confusion tricks). Returns an error code or the auth context.
 */
export async function verifyJwt(token: unknown): Promise<Auth | 'invalid' | 'expired'> {
  if (typeof token !== 'string' || token.length > 8192) return 'invalid';
  let claims: Record<string, unknown>;
  try {
    claims = (await verifyToken(token, projects.current())) as Record<string, unknown>;
  } catch (e) {
    return (e as { code?: string }).code === 'ERR_JWT_EXPIRED' ? 'expired' : 'invalid';
  }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return 'invalid';
  const role = claims.role;
  if (typeof role !== 'string' || !ROLES.has(role)) return 'invalid';
  const exp = typeof claims.exp === 'number' ? claims.exp : null;
  const claimsJson = JSON.stringify(claims);
  return {
    role: role as Role,
    claims,
    claimsJson,
    key: createHash('sha256').update(claimsJson).digest('base64url'),
    exp,
  };
}
