import type { FastifyRequest } from 'fastify';
import type { JWTPayload } from 'jose';
import { verifyJwt } from './jwt.js';
import { pool } from './db.js';
import { E } from './errors.js';
import { findUserById, isBanned, type UserRow } from './users.js';
import type { Ctx } from './audit.js';

export function ctxOf(req: FastifyRequest): Ctx {
  const ua = req.headers['user-agent'];
  return { ip: req.ip || null, userAgent: typeof ua === 'string' ? ua : null };
}

function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  if (!h || !h.toLowerCase().startsWith('bearer ')) return null;
  return h.slice(7).trim() || null;
}

/** Every request (except health + email links) must carry a valid project API key. */
export async function requireApiKey(req: FastifyRequest): Promise<JWTPayload> {
  const key = req.headers.apikey;
  if (typeof key !== 'string' || !key) throw E.noApiKey();
  try {
    const payload = await verifyJwt(key);
    if (payload.role !== 'anon' && payload.role !== 'service_role') throw new Error();
    return payload;
  } catch {
    throw E.badApiKey();
  }
}

/** Requires a valid user access token whose session is still active. */
export async function requireUser(
  req: FastifyRequest,
): Promise<{ user: UserRow; sessionId: string; claims: JWTPayload; aal: 'aal1' | 'aal2' }> {
  const token = bearer(req);
  if (!token) throw E.noAuth();
  let claims: JWTPayload;
  try {
    claims = await verifyJwt(token);
  } catch {
    throw E.badJwt();
  }
  if (claims.role !== 'authenticated' || typeof claims.sub !== 'string' || typeof claims.session_id !== 'string') {
    throw E.badJwt();
  }
  const sessionId = claims.session_id;
  const { rows } = await pool.query<{ aal: 'aal1' | 'aal2' }>(
    'SELECT aal FROM auth.sessions WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL',
    [sessionId, claims.sub],
  );
  if (!rows.length) throw E.sessionGone();
  const user = await findUserById(claims.sub);
  if (!user) throw E.sessionGone();
  if (isBanned(user)) throw E.banned();
  return { user, sessionId, claims, aal: rows[0]!.aal };
}

/** Admin endpoints: Bearer must be the service_role key. */
export async function requireServiceRole(req: FastifyRequest): Promise<void> {
  const token = bearer(req);
  if (!token) throw E.noAuth();
  try {
    const claims = await verifyJwt(token);
    if (claims.role !== 'service_role') throw E.forbidden();
  } catch (err) {
    throw err instanceof Error && 'errorCode' in err ? err : E.badJwt();
  }
}
