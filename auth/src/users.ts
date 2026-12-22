// User, session and token data access.
import { config } from './config.js';
import { apiUrl } from './env.js';
import { pool, type Tx } from './db.js';
import { codeHash, pkceChallenge, randomCode, randomToken, safeEqual, sha256 } from './crypto.js';
import { signAccessToken, type Amr } from './jwt.js';
import { getSettings } from './settings.js';
import type { Ctx } from './audit.js';

export interface UserRow {
  id: string;
  aud: string;
  role: string;
  email: string | null;
  encrypted_password: string | null;
  email_confirmed_at: Date | null;
  last_sign_in_at: Date | null;
  raw_app_meta_data: Record<string, unknown>;
  raw_user_meta_data: Record<string, unknown>;
  banned_until: Date | null;
  email_change: string | null;
  email_change_sent_at: Date | null;
  email_change_confirm_status: number;
  created_at: Date;
  updated_at: Date;
}

/** Public shape returned to clients — never includes the password hash. */
export function publicUser(u: UserRow) {
  return {
    id: u.id,
    aud: u.aud,
    role: u.role,
    email: u.email,
    email_confirmed_at: u.email_confirmed_at,
    confirmed_at: u.email_confirmed_at,
    // waiting email change (Supabase: new_email / email_change_sent_at)
    ...(u.email_change ? { new_email: u.email_change, email_change_sent_at: u.email_change_sent_at } : {}),
    last_sign_in_at: u.last_sign_in_at,
    app_metadata: u.raw_app_meta_data,
    user_metadata: u.raw_user_meta_data,
    banned_until: u.banned_until,
    created_at: u.created_at,
    updated_at: u.updated_at,
    is_anonymous: false,
  };
}

/** Full user with identities and 2-step factors (Supabase shape). */
export async function fullUser(u: UserRow, db: Tx | typeof pool = pool) {
  const [ids, factors] = await Promise.all([
    db.query(
      `SELECT id::text AS identity_id, provider_id AS id, user_id, identity_data, provider, email,
              created_at, updated_at, last_sign_in_at
       FROM auth.identities WHERE user_id = $1 ORDER BY created_at`,
      [u.id],
    ),
    db.query(
      `SELECT id, factor_type, status, friendly_name, created_at, updated_at
       FROM auth.mfa_factors WHERE user_id = $1 ORDER BY created_at`,
      [u.id],
    ),
  ]);
  return { ...publicUser(u), identities: ids.rows, factors: factors.rows };
}

export function isBanned(u: UserRow): boolean {
  return !!u.banned_until && u.banned_until.getTime() > Date.now();
}

export async function findUserByEmail(email: string, db: Tx | typeof pool = pool): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>('SELECT * FROM auth.users WHERE lower(email) = lower($1)', [email]);
  return rows[0] ?? null;
}

export async function findUserById(id: string, db: Tx | typeof pool = pool): Promise<UserRow | null> {
  const { rows } = await db.query<UserRow>('SELECT * FROM auth.users WHERE id = $1', [id]);
  return rows[0] ?? null;
}

export type Aal = 'aal1' | 'aal2';

/** Creates a session + refresh token and returns a Supabase-compatible session object. */
export async function createSession(c: Tx, account: UserRow, ctx: Ctx, method = 'password') {
  // Apps read last_sign_in_at in the answer (FlutterFlow takes an empty one as "not signed in"),
  // so it is set here, for every way in: sign-up and Google / Apple too.
  const { rows: fresh } = await c.query<UserRow>('UPDATE auth.users SET last_sign_in_at = now() WHERE id = $1 RETURNING *', [account.id]);
  const user = fresh[0] ?? account;
  const amr: Amr[] = [{ method, timestamp: Math.floor(Date.now() / 1000) }];
  const { rows } = await c.query<{ id: string }>(
    'INSERT INTO auth.sessions (user_id, user_agent, ip, aal, amr) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [user.id, ctx.userAgent?.slice(0, 512) ?? null, ctx.ip, 'aal1', JSON.stringify(amr)],
  );
  const sessionId = rows[0]!.id;
  const refreshToken = await issueRefreshToken(c, user.id, sessionId);
  return buildSession(c, user, sessionId, refreshToken);
}

export async function issueRefreshToken(c: Tx, userId: string, sessionId: string): Promise<string> {
  const token = randomToken();
  await c.query(
    `INSERT INTO auth.refresh_tokens (token_hash, session_id, user_id, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(days => $4))`,
    [sha256(token), sessionId, userId, config.refreshTokenTtlDays],
  );
  return token;
}

/** Builds the session response using the session's stored assurance level. */
export async function buildSession(c: Tx | typeof pool, user: UserRow, sessionId: string, refreshToken: string) {
  const { rows } = await c.query<{ aal: Aal; amr: Amr[] }>('SELECT aal, amr FROM auth.sessions WHERE id = $1', [sessionId]);
  const { token, expiresAt } = await signAccessToken(user, sessionId, rows[0]?.aal ?? 'aal1', rows[0]?.amr ?? []);
  return {
    access_token: token,
    token_type: 'bearer',
    expires_in: config.jwtExpiry,
    expires_at: expiresAt,
    refresh_token: refreshToken,
    user: await fullUser(user, c),
  };
}

export async function revokeSession(c: Tx | typeof pool, sessionId: string): Promise<void> {
  await c.query('UPDATE auth.sessions SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL', [sessionId]);
  await c.query('UPDATE auth.refresh_tokens SET revoked = true WHERE session_id = $1 AND NOT revoked', [sessionId]);
}

export async function revokeAllSessions(c: Tx | typeof pool, userId: string, exceptSessionId?: string): Promise<void> {
  await c.query(
    `UPDATE auth.sessions SET revoked_at = now()
     WHERE user_id = $1 AND revoked_at IS NULL AND ($2::uuid IS NULL OR id <> $2::uuid)`,
    [userId, exceptSessionId ?? null],
  );
  await c.query(
    `UPDATE auth.refresh_tokens SET revoked = true
     WHERE user_id = $1 AND NOT revoked AND ($2::uuid IS NULL OR session_id <> $2::uuid)`,
    [userId, exceptSessionId ?? null],
  );
}

// ---------------------------------------------------------------- email links + 6-digit codes
export type OttType = 'confirmation' | 'recovery' | 'magiclink' | 'reauthentication' | 'email_change_new' | 'email_change_current';
export const MAX_CODE_ATTEMPTS = 5;

export interface Pkce {
  challenge: string;
  method: 's256' | 'plain';
}

/**
 * Creates a single-use email token: a long link token AND a 6-digit code (same expiry).
 * Older unused tokens of the same type for this user are invalidated.
 */
export async function createOneTimeToken(
  c: Tx | typeof pool,
  userId: string,
  type: OttType,
  pkce?: Pkce | null,
): Promise<{ token: string; code: string }> {
  const token = randomToken();
  const code = randomCode();
  // links people may open later (sign-up, email change) last a day; sign-in codes are short
  const minutes = type === 'confirmation' || type.startsWith('email_change') ? 24 * 60 : (await getSettings()).general.otp_expiry_minutes;
  await c.query(
    `UPDATE auth.one_time_tokens SET used_at = now() WHERE user_id = $1 AND token_type = $2 AND used_at IS NULL`,
    [userId, type],
  );
  await c.query(
    `INSERT INTO auth.one_time_tokens
       (user_id, token_type, token_hash, code_hash, code_challenge, code_challenge_method, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7))`,
    [userId, type, sha256(token), codeHash(`${userId}:${type}`, code), pkce?.challenge ?? null, pkce?.method ?? null, minutes],
  );
  return { token, code };
}

interface Consumed {
  user_id: string;
  code_challenge: string | null;
  code_challenge_method: string | null;
}

/** Consumes a link token (or its token_hash). Null if invalid / expired / used. */
export async function consumeLinkToken(c: Tx, token: string, types: OttType[]): Promise<(Consumed & { token_type: OttType }) | null> {
  const { rows } = await c.query<Consumed & { token_type: OttType }>(
    `UPDATE auth.one_time_tokens SET used_at = now()
     WHERE token_hash = $1 AND token_type = ANY($2) AND used_at IS NULL AND expires_at > now()
     RETURNING user_id, token_type, code_challenge, code_challenge_method`,
    [sha256(token), types],
  );
  return rows[0] ?? null;
}

/**
 * Consumes a 6-digit code for a user. Every wrong guess counts; after MAX_CODE_ATTEMPTS the code is dead.
 * Returns the token type that matched, or null.
 */
export async function consumeCode(c: Tx, userId: string, types: OttType[], code: string): Promise<OttType | null> {
  if (!/^\d{6}$/.test(code)) return null;
  const { rows } = await c.query<{ id: string; token_type: OttType; code_hash: string; attempts: number }>(
    `SELECT id, token_type, code_hash, attempts FROM auth.one_time_tokens
     WHERE user_id = $1 AND token_type = ANY($2) AND used_at IS NULL AND expires_at > now() AND code_hash IS NOT NULL
     ORDER BY created_at DESC FOR UPDATE`,
    [userId, types],
  );
  for (const r of rows) {
    if (r.attempts >= MAX_CODE_ATTEMPTS) continue;
    if (safeEqual(codeHash(`${userId}:${r.token_type}`, code), r.code_hash)) {
      await c.query('UPDATE auth.one_time_tokens SET used_at = now() WHERE id = $1', [r.id]);
      return r.token_type;
    }
  }
  // Wrong code: count the attempt against every live token of these types.
  await c.query(
    `UPDATE auth.one_time_tokens SET attempts = attempts + 1
     WHERE user_id = $1 AND token_type = ANY($2) AND used_at IS NULL`,
    [userId, types],
  );
  return null;
}

export function verifyLink(token: string, type: 'signup' | 'recovery' | 'magiclink' | 'email_change', redirectTo: string): string {
  const u = new URL(`${apiUrl()}/auth/v1/verify`);
  u.searchParams.set('token', token);
  u.searchParams.set('type', type);
  u.searchParams.set('redirect_to', redirectTo);
  return u.toString();
}

// ---------------------------------------------------------------- PKCE auth codes
export function readPkce(body: Record<string, unknown>): Pkce | null {
  const challenge = body.code_challenge;
  const method = String(body.code_challenge_method ?? 's256').toLowerCase();
  if (typeof challenge !== 'string' || !challenge) return null;
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(challenge) || (method !== 's256' && method !== 'plain')) return null;
  return { challenge, method };
}

/** Stores a short-lived auth code that the app swaps (with its verifier) for a session. */
export async function createAuthCode(c: Tx, userId: string, pkce: Pkce, method: string): Promise<string> {
  const code = randomToken();
  await c.query(
    `INSERT INTO auth.flow_state (auth_code_hash, code_challenge, code_challenge_method, user_id, authentication_method, expires_at)
     VALUES ($1, $2, $3, $4, $5, now() + interval '5 minutes')`,
    [sha256(code), pkce.challenge, pkce.method, userId, method],
  );
  return code;
}

/** Swaps an auth code + verifier for the user id. Null if wrong / expired / used. */
export async function consumeAuthCode(c: Tx, code: string, verifier: string): Promise<{ user_id: string; method: string } | null> {
  const { rows } = await c.query<{ id: string; user_id: string; code_challenge: string; code_challenge_method: string; authentication_method: string }>(
    `SELECT id, user_id, code_challenge, code_challenge_method, authentication_method FROM auth.flow_state
     WHERE auth_code_hash = $1 AND used_at IS NULL AND expires_at > now() FOR UPDATE`,
    [sha256(code)],
  );
  const f = rows[0];
  if (!f) return null;
  await c.query('UPDATE auth.flow_state SET used_at = now() WHERE id = $1', [f.id]); // single use, even on failure
  const expected = f.code_challenge_method === 'plain' ? verifier : pkceChallenge(verifier);
  if (!safeEqual(expected, f.code_challenge)) return null;
  return { user_id: f.user_id, method: f.authentication_method };
}
