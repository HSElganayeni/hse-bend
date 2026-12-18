// Public auth endpoints (Supabase-compatible paths, mounted at /auth/v1 by Nginx).
import { jwks } from '../signing.js';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { pool, tx, type Tx } from '../db.js';
import { codeHash, hashPassword, safeEqual, sha256, verifyPassword } from '../crypto.js';
import { AuthError, E, isEmailTaken } from '../errors.js';
import { audit, type Ctx } from '../audit.js';
import { sendAuthEmail } from '../mailer.js';
import { cacheReady, limits } from '../ratelimit.js';
import { ctxOf, requireUser } from '../guards.js';
import { cleanEmail, cleanMetadata, cleanPassword, obj } from '../validate.js';
import { altchaChallenge, requireCaptcha } from '../captcha.js';
import { getSettings, safeRedirect } from '../settings.js';
import { PROVIDERS, verifyIdToken, type Provider } from '../providers.js';
import { signInWithProvider } from './oauth.js';
import {
  buildSession,
  consumeAuthCode,
  consumeCode,
  consumeLinkToken,
  createAuthCode,
  createOneTimeToken,
  createSession,
  findUserByEmail,
  findUserById,
  fullUser,
  isBanned,
  issueRefreshToken,
  readPkce,
  revokeAllSessions,
  revokeSession,
  verifyLink,
  type OttType,
  type UserRow,
} from '../users.js';

type Q = Record<string, string | undefined>;

/** A refresh token used twice within this window (same session) is a race, not theft. */
const REFRESH_REUSE_GRACE_MS = 10_000;

async function redirectFrom(req: FastifyRequest): Promise<string> {
  const q = (req.query ?? {}) as Q;
  const b = obj(req.body);
  const requested =
    q.redirect_to ??
    (typeof b.redirect_to === 'string' ? b.redirect_to : undefined) ??
    (typeof b.email_redirect_to === 'string' ? b.email_redirect_to : undefined);
  const safe = await safeRedirect(requested);
  if (!safe) throw E.badRedirect();
  return safe;
}

/** Runs in the background so response time never reveals whether an account exists. */
function background(task: () => Promise<void>): void {
  task().catch((err) => console.error('background task failed:', (err as Error).message));
}

/** Same shape as a real signup response — returned when the email is already registered. */
function fakeUser(email: string, data: Record<string, unknown>) {
  const now = new Date();
  return {
    id: randomUUID(),
    aud: 'authenticated',
    role: 'authenticated',
    email,
    email_confirmed_at: null,
    confirmed_at: null,
    last_sign_in_at: null,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: data,
    banned_until: null,
    created_at: now,
    updated_at: now,
    is_anonymous: false,
    identities: [],
    factors: [],
  };
}

/** A sign-in counts as recent for this long (password changes without a code). */
const RECENT_SIGN_IN_SECONDS = 60 * 60;

/**
 * Rules for changing a password from a signed-in session:
 *  - users with 2-step verification on must have passed it in this session (aal2);
 *  - the session must have signed in (or reset the password) within the last hour,
 *    otherwise a code from GET /reauthenticate must be sent as "nonce".
 */
async function checkPasswordChange(user: UserRow, sessionId: string, aal: 'aal1' | 'aal2', nonce: unknown, ctx: Ctx) {
  const { rows: f } = await pool.query("SELECT 1 FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified' LIMIT 1", [user.id]);
  if (f.length && aal !== 'aal2') {
    await audit('password_change_blocked', ctx, user.id, { reason: 'mfa_required' });
    throw E.insufficientAal();
  }
  if (typeof nonce === 'string' && nonce) {
    if (!(await limits.verifyPerEmail.hit(`reauth:${user.id}`))) throw E.rateLimited();
    const ok = await tx(async (c) => !!(await consumeCode(c, user.id, ['reauthentication'], nonce.trim())));
    if (!ok) throw E.reauthInvalid();
    return;
  }
  const { rows } = await pool.query<{ last: string | null }>(
    `SELECT max((a->>'timestamp')::bigint)::text AS last
     FROM auth.sessions s, jsonb_array_elements(s.amr) a WHERE s.id = $1`,
    [sessionId],
  );
  const last = Number(rows[0]?.last ?? 0);
  if (!last || Date.now() / 1000 - last > RECENT_SIGN_IN_SECONDS) {
    await audit('password_change_blocked', ctx, user.id, { reason: 'reauthentication_needed' });
    throw E.reauthNeeded();
  }
}

async function sendCodeEmail(user: UserRow, type: 'confirmation' | 'recovery' | 'magiclink', redirect: string, pkce: ReturnType<typeof readPkce>) {
  const { token, code } = await createOneTimeToken(pool, user.id, type, pkce);
  const linkType = type === 'confirmation' ? 'signup' : type;
  await sendAuthEmail(user.email!, type === 'confirmation' ? 'confirmation' : type === 'recovery' ? 'recovery' : 'magic_link', {
    Token: code,
    TokenHash: token,
    ConfirmationURL: verifyLink(token, linkType, redirect),
    RedirectTo: redirect,
  });
}

/**
 * Email change: the new address waits in users.email_change until confirmed by a code / link sent
 * to it — and, with "secure email change" (default), also by one sent to the current address.
 */
/** Checks run before anything is saved. Counted first, so it can't be used to probe which addresses exist. */
async function checkEmailChange(user: UserRow, newEmail: string, ctx: Ctx): Promise<void> {
  if (!(await limits.emailChangePerUser.hit(user.id)) || !(await limits.emailChangePerIp.hit(`${ctx.ip}`))) throw E.rateLimited();
  const taken = await findUserByEmail(newEmail);
  if (taken && taken.id !== user.id) throw E.emailExists();
}

async function requestEmailChange(user: UserRow, newEmail: string, redirect: string, ctx: Ctx): Promise<UserRow> {
  // both confirmations needed when the current address is confirmed and the setting is on
  const both = !!user.email && !!user.email_confirmed_at && (await getSettings()).general.secure_email_change;
  const { updated, sends } = await tx(async (c) => {
    const { rows } = await c.query<UserRow>(
      `UPDATE auth.users SET email_change = $2, email_change_sent_at = now(), email_change_confirm_status = $3, updated_at = now()
       WHERE id = $1 RETURNING *`,
      [user.id, newEmail, both ? 0 : 1], // 0 = two confirmations to go, 1 = one
    );
    // a new request replaces the old one: its links stop working
    await c.query(
      `UPDATE auth.one_time_tokens SET used_at = now() WHERE user_id = $1 AND token_type IN ('email_change_new', 'email_change_current') AND used_at IS NULL`,
      [user.id],
    );
    const out: { to: string; token: string; code: string }[] = [{ to: newEmail, ...(await createOneTimeToken(c, user.id, 'email_change_new')) }];
    if (both) out.push({ to: user.email!, ...(await createOneTimeToken(c, user.id, 'email_change_current')) });
    return { updated: rows[0]!, sends: out };
  });
  for (const m of sends)
    await sendAuthEmail(m.to, 'email_change', {
      Token: m.code,
      TokenHash: m.token,
      ConfirmationURL: verifyLink(m.token, 'email_change', redirect),
      RedirectTo: redirect,
      Email: user.email ?? '',
      NewEmail: newEmail,
    });
  await audit('email_change_requested', ctx, user.id, { both });
  return updated;
}

const EMAIL_CHANGE_HALF = 'Confirmation link accepted. Please proceed to confirm link sent to the other email';

/** One email-change confirmation used: the first of two only counts; the last one switches the address. */
async function confirmEmailChange(c: Tx, userId: string): Promise<{ user: UserRow; half?: boolean } | { error: AuthError }> {
  const { rows } = await c.query<UserRow>('SELECT * FROM auth.users WHERE id = $1 FOR UPDATE', [userId]);
  const u = rows[0];
  if (!u?.email_change) return { error: E.otpExpired() };
  if (u.email_change_confirm_status === 0) {
    await c.query('UPDATE auth.users SET email_change_confirm_status = 1, updated_at = now() WHERE id = $1', [userId]);
    return { user: u, half: true };
  }
  const other = await c.query('SELECT 1 FROM auth.users WHERE lower(email) = lower($1) AND id <> $2', [u.email_change, userId]);
  if (other.rows.length) return { error: E.emailExists() };
  const { rows: done } = await c.query<UserRow>(
    `UPDATE auth.users SET email = email_change, email_change = NULL, email_change_sent_at = NULL, email_change_confirm_status = 0,
       email_confirmed_at = now(), updated_at = now()
     WHERE id = $1 RETURNING *`,
    [userId],
  );
  // the email sign-in identity follows the address
  await c.query(
    `UPDATE auth.identities SET email = $2, identity_data = identity_data || jsonb_build_object('email', $2::text), updated_at = now()
     WHERE user_id = $1 AND provider = 'email'`,
    [userId, done[0]!.email],
  );
  await c.query(
    `UPDATE auth.one_time_tokens SET used_at = now() WHERE user_id = $1 AND token_type IN ('email_change_new', 'email_change_current') AND used_at IS NULL`,
    [userId],
  );
  return { user: done[0]! };
}

// Which stored token types each Supabase verify "type" may consume.
const VERIFY_TYPES: Record<string, OttType[]> = {
  signup: ['confirmation'],
  email: ['magiclink', 'confirmation'],
  magiclink: ['magiclink'],
  recovery: ['recovery'],
  email_change: ['email_change_new', 'email_change_current'],
};

/**
 * Verifies an email link token / token_hash, or an email + 6-digit code.
 * Returns either a session, or (for web apps using PKCE links) an auth code to swap.
 */
async function verify(
  input: { type: unknown; token?: unknown; token_hash?: unknown; email?: unknown },
  ctx: Ctx,
  viaLink: boolean,
): Promise<{ session?: Awaited<ReturnType<typeof createSession>>; authCode?: string; message?: string; type: string; user: UserRow }> {
  const type = typeof input.type === 'string' ? input.type : '';
  const types = VERIFY_TYPES[type];
  if (!types) throw E.validation('type must be one of: signup, email, magiclink, recovery, email_change');

  const byCode = typeof input.email === 'string' && typeof input.token === 'string' && /^\d{6}$/.test(input.token);
  const email = byCode ? cleanEmail(input.email) : null;
  if (email && !(await limits.verifyPerEmail.hit(email))) throw E.rateLimited();

  const result = await tx(async (c: Tx) => {
    let userId: string | null = null;
    let pkce: { challenge: string; method: string } | null = null;
    if (byCode && type === 'email_change') {
      // the code may come with the current address or the new one
      // only users with a live code for that address; a wrong guess counts for them, not for others
      const { rows: cands } = await c.query<{ id: string; kind: OttType }>(
        `SELECT DISTINCT u.id, t.token_type AS kind FROM auth.users u
         JOIN auth.one_time_tokens t ON t.user_id = u.id AND t.used_at IS NULL AND t.expires_at > now()
           AND ((lower(u.email) = $1 AND t.token_type = 'email_change_current') OR (lower(u.email_change) = $1 AND t.token_type = 'email_change_new'))`,
        [email],
      );
      const token = String(input.token);
      for (const u of cands) {
        // only test the code against the user whose stored hash matches, so others' attempts aren't burned
        const { rows: hit } = await c.query<{ code_hash: string }>(
          `SELECT code_hash FROM auth.one_time_tokens WHERE user_id = $1 AND token_type = $2 AND used_at IS NULL AND expires_at > now() AND code_hash IS NOT NULL`,
          [u.id, u.kind],
        );
        if (hit.some((h) => safeEqual(codeHash(`${u.id}:${u.kind}`, token), h.code_hash)) && (await consumeCode(c, u.id, [u.kind], token))) {
          userId = u.id;
          break;
        }
      }
      // wrong code: count it where there is exactly one candidate (the normal case)
      if (!userId && cands.length === 1) await consumeCode(c, cands[0]!.id, [cands[0]!.kind], token);
    } else if (byCode) {
      const user = await findUserByEmail(email!, c);
      if (user && (await consumeCode(c, user.id, types, String(input.token)))) userId = user.id;
    } else {
      const raw = typeof input.token_hash === 'string' ? input.token_hash : typeof input.token === 'string' ? input.token : '';
      if (raw.length >= 20 && raw.length <= 128) {
        const t = await consumeLinkToken(c, raw, types);
        if (t) {
          userId = t.user_id;
          if (t.code_challenge) pkce = { challenge: t.code_challenge, method: t.code_challenge_method ?? 's256' };
        }
      }
    }
    if (!userId) return { error: E.otpExpired() };

    if (type === 'email_change') {
      const r = await confirmEmailChange(c, userId);
      if ('error' in r) return r;
      if (isBanned(r.user)) return { error: E.banned() };
      if (r.half) return { user: r.user, message: EMAIL_CHANGE_HALF };
      return { user: r.user, session: await createSession(c, r.user, ctx, 'email_change') };
    }

    const { rows } = await c.query<UserRow>(
      `UPDATE auth.users
       SET email_confirmed_at = COALESCE(email_confirmed_at, now()), last_sign_in_at = now(), updated_at = now()
       WHERE id = $1 RETURNING *`,
      [userId],
    );
    const user = rows[0]!;
    if (isBanned(user)) return { error: E.banned() };
    const method = type === 'recovery' ? 'recovery' : 'otp';
    if (viaLink && pkce) {
      return { user, authCode: await createAuthCode(c, user.id, pkce as never, method) };
    }
    return { user, session: await createSession(c, user, ctx, method) };
  }).catch((e) => {
    throw isEmailTaken(e) ? E.emailExists() : e;
  });

  // A wrong code must still count, so errors are returned (committed) and thrown here.
  if ('error' in result && result.error) throw result.error;
  const ok = result as { user: UserRow; session?: Awaited<ReturnType<typeof createSession>>; authCode?: string; message?: string };
  const action =
    type === 'email_change' ? (ok.message ? 'email_change_half_confirmed' : 'email_changed') : type === 'recovery' ? 'recovery_verified' : type === 'signup' ? 'user_confirmed' : 'otp_verified';
  await audit(action, ctx, ok.user.id, {
    method: byCode ? 'code' : 'link',
  });
  return { ...ok, type };
}

export async function publicRoutes(app: FastifyInstance): Promise<void> {
  // Public keys that check access tokens (ES256, signing.ts). Supabase clients and other services use it.
  app.get('/.well-known/jwks.json', { logLevel: 'warn' }, async () => jwks());

  app.get('/health', { logLevel: 'warn' }, async () => {
    await pool.query('SELECT 1');
    return { status: 'ok', name: 'hse-auth', cache: cacheReady() ? 'ok' : 'unavailable' };
  });

  app.get('/settings', async () => {
    const s = await getSettings();
    return {
      external: { email: true, phone: false, google: s.google.enabled, apple: s.apple.enabled },
      disable_signup: s.general.disable_signup,
      mailer_autoconfirm: !s.general.require_email_confirm,
      phone_autoconfirm: false,
      sms_provider: '',
      saml_enabled: false,
      // HSE: which spam protection the app must show (null = off)
      captcha: s.captcha.provider === 'off' ? null : { provider: s.captcha.provider, site_key: s.captcha.site_key || null },
    };
  });

  // ALTCHA challenge for apps (no API key needed at the gateway: it only hands out a signed puzzle).
  app.get('/captcha/challenge', async (req, reply) => {
    const c = (await getSettings()).captcha;
    if (c.provider !== 'altcha') throw E.validation('ALTCHA protection is not turned on');
    if (!(await limits.captchaPerIp.hit(`${ctxOf(req).ip}`))) throw E.rateLimited();
    reply.header('cache-control', 'no-store');
    return altchaChallenge(c.altcha_difficulty);
  });

  // ---------------------------------------------------------------- signup
  app.post('/signup', async (req) => {
    const ctx = ctxOf(req);
    const s = (await getSettings()).general;
    if (s.disable_signup) throw E.signupDisabled();
    const b = obj(req.body);
    const email = cleanEmail(b.email);
    const password = cleanPassword(b.password, s.min_password_length);
    const data = cleanMetadata(b.data) ?? {};
    const redirect = await redirectFrom(req);
    const pkce = readPkce(b);
    await requireCaptcha(b, ctx.ip); // first: refused bots don't use up the sign-up limit
    if (!(await limits.signupPerIp.hit(`${ctx.ip}`))) throw E.rateLimited();

    const hash = await hashPassword(password);
    const result = await tx(async (c) => {
      const { rows } = await c.query<UserRow>(
        `INSERT INTO auth.users (email, encrypted_password, raw_user_meta_data, email_confirmed_at)
         VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END)
         ON CONFLICT ((lower(email))) DO NOTHING
         RETURNING *`,
        [email, hash, JSON.stringify(data), !s.require_email_confirm],
      );
      const user = rows[0];
      if (!user) return { kind: 'exists' as const };
      if (s.require_email_confirm) return { kind: 'confirm' as const, user };
      return { kind: 'session' as const, user, session: await createSession(c, user, ctx, 'password') };
    });

    if (result.kind === 'exists') {
      if (!s.require_email_confirm) throw E.userExists();
      await audit('signup_existing_email', ctx, null, { email });
      return fakeUser(email, data); // don't reveal that the account exists
    }
    await audit('signup', ctx, result.user.id);
    if (result.kind === 'confirm') {
      const user = result.user;
      background(() => sendCodeEmail(user, 'confirmation', redirect, pkce));
      return fullUser(user);
    }
    return result.session;
  });

  // ---------------------------------------------------------------- email code / magic link sign-in
  app.post('/otp', async (req) => {
    const ctx = ctxOf(req);
    const b = obj(req.body);
    if (b.phone !== undefined) throw E.validation('Phone sign-in is not enabled');
    const email = cleanEmail(b.email);
    const createUser = b.create_user !== false;
    const data = cleanMetadata(b.data) ?? {};
    const redirect = await redirectFrom(req);
    const pkce = readPkce(b);
    await requireCaptcha(b, ctx.ip);
    if (!(await limits.emailPerIp.hit(`${ctx.ip}`))) throw E.rateLimited();
    if (!(await limits.otpCooldown.hit(email))) throw E.rateLimited();
    if (!(await limits.emailPerAddress.hit(`otp:${email}`))) throw E.rateLimited();

    background(async () => {
      const s = (await getSettings()).general;
      let user = await findUserByEmail(email);
      if (!user) {
        if (!createUser || s.disable_signup) return; // silently: no account enumeration
        const { rows } = await pool.query<UserRow>(
          `INSERT INTO auth.users (email, raw_user_meta_data) VALUES ($1, $2)
           ON CONFLICT ((lower(email))) DO NOTHING RETURNING *`,
          [email, JSON.stringify(data)],
        );
        user = rows[0] ?? (await findUserByEmail(email));
        if (!user) return;
        await audit('signup', ctx, user.id, { method: 'otp' });
      }
      if (isBanned(user)) return;
      await sendCodeEmail(user, 'magiclink', redirect, pkce);
      await audit('otp_requested', ctx, user.id);
    });
    return {};
  });

  // ---------------------------------------------------------------- token
  app.post('/token', async (req) => {
    const grant = ((req.query ?? {}) as Q).grant_type;
    const ctx = ctxOf(req);
    const b = obj(req.body);

    if (grant === 'password') {
      const email = cleanEmail(b.email);
      const password = typeof b.password === 'string' ? b.password : '';
      if (!password || password.length > 128) throw E.invalidCredentials();
      await requireCaptcha(b, ctx.ip);
      if (!(await limits.loginPerIp.hit(`${ctx.ip}`))) throw E.rateLimited();
      if (await limits.loginFailPerEmail.blocked(email)) {
        await audit('login_locked', ctx, null, { email });
        throw E.rateLimited();
      }
      const user = await findUserByEmail(email);
      const { ok, needsRehash } = await verifyPassword(password, user?.encrypted_password ?? null);
      if (!user || !ok) {
        await limits.loginFailPerEmail.hit(email);
        await audit('login_failed', ctx, user?.id ?? null, { email });
        throw E.invalidCredentials();
      }
      await limits.loginFailPerEmail.clear(email);
      if (isBanned(user)) throw E.banned();
      if ((await getSettings()).general.require_email_confirm && !user.email_confirmed_at) throw E.emailNotConfirmed();

      const newHash = needsRehash ? await hashPassword(password) : null; // bcrypt → argon2id upgrade
      const session = await tx(async (c) => {
        const { rows } = await c.query<UserRow>(
          `UPDATE auth.users SET last_sign_in_at = now(), encrypted_password = COALESCE($2, encrypted_password)
           WHERE id = $1 RETURNING *`,
          [user.id, newHash],
        );
        return createSession(c, rows[0]!, ctx, 'password');
      });
      await audit('login', ctx, user.id, needsRehash ? { password_rehashed: true } : {});
      return session;
    }

    if (grant === 'refresh_token') {
      const token = b.refresh_token;
      if (typeof token !== 'string' || !token || token.length > 128) throw E.refreshNotFound();
      if (!(await limits.refreshPerIp.hit(`${ctx.ip}`))) throw E.rateLimited();
      const result = await tx(async (c) => {
        const { rows } = await c.query<{
          id: string; revoked: boolean; session_id: string; user_id: string; expires_at: Date; revoked_at: Date | null;
          rotated_at: Date | null;
        }>(
          `SELECT rt.id, rt.revoked, rt.session_id, rt.user_id, rt.expires_at, s.revoked_at, rt.revoked_at AS rotated_at
           FROM auth.refresh_tokens rt JOIN auth.sessions s ON s.id = rt.session_id
           WHERE rt.token_hash = $1 FOR UPDATE OF rt, s`,
          [sha256(token)],
        );
        const rt = rows[0];
        if (!rt) return { error: E.refreshNotFound() };
        if (rt.revoked) {
          // Used again within a few seconds of its rotation, on a live session: a normal race
          // (two tabs, an app waking up) → give this caller its own new token.
          const race =
            !rt.revoked_at && rt.rotated_at && Date.now() - rt.rotated_at.getTime() <= REFRESH_REUSE_GRACE_MS;
          if (!race) {
            await revokeSession(c, rt.session_id); // a used token came back → likely stolen
            return { error: E.refreshReused(), reuse: rt };
          }
        }
        if (rt.revoked_at || rt.expires_at.getTime() <= Date.now()) return { error: E.refreshNotFound() };
        const user = await findUserById(rt.user_id, c);
        if (!user) return { error: E.refreshNotFound() };
        if (isBanned(user)) return { error: E.banned() };
        await c.query('UPDATE auth.refresh_tokens SET revoked = true, revoked_at = COALESCE(revoked_at, now()) WHERE id = $1', [rt.id]);
        await c.query('UPDATE auth.sessions SET refreshed_at = now() WHERE id = $1', [rt.session_id]);
        const next = await issueRefreshToken(c, user.id, rt.session_id);
        return { session: await buildSession(c, user, rt.session_id, next) };
      });
      if ('error' in result && result.error) {
        if ('reuse' in result && result.reuse) {
          await audit('refresh_token_reuse_detected', ctx, result.reuse.user_id, { session_id: result.reuse.session_id });
        }
        throw result.error;
      }
      return (result as { session: unknown }).session;
    }

    // Web apps (PKCE): swap the ?code= from a redirect + the code_verifier for a session.
    if (grant === 'pkce') {
      const code = typeof b.auth_code === 'string' ? b.auth_code : '';
      const verifier = typeof b.code_verifier === 'string' ? b.code_verifier : '';
      if (!code || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw E.badCodeVerifier();
      if (!(await limits.verifyPerIp.hit(`${ctx.ip}`))) throw E.rateLimited();
      const session = await tx(async (c) => {
        const f = await consumeAuthCode(c, code, verifier);
        if (!f) return null;
        const user = await findUserById(f.user_id, c);
        if (!user || isBanned(user)) return null;
        return createSession(c, user, ctx, f.method);
      });
      if (!session) throw E.badCodeVerifier();
      await audit('login', ctx, session.user.id, { method: 'pkce' });
      return session;
    }

    // Native apps: "Sign in with Apple / Google" buttons give an ID token.
    if (grant === 'id_token') {
      const provider = String(b.provider ?? '') as Provider;
      if (!PROVIDERS.includes(provider)) throw E.validation('provider must be "google" or "apple"');
      const idToken = typeof b.id_token === 'string' ? b.id_token : '';
      if (!idToken || idToken.length > 8192) throw E.badIdToken();
      if (!(await limits.oauthPerIp.hit(`${ctx.ip}`))) throw E.rateLimited();
      const pu = await verifyIdToken(provider, idToken);
      if (pu.nonce) {
        // The app sends its raw nonce; the token holds it raw or SHA-256 hashed (Apple).
        const n = typeof b.nonce === 'string' ? b.nonce : '';
        if (!n || (n !== pu.nonce && sha256(n) !== pu.nonce)) throw E.badNonce();
      }
      return signInWithProvider(provider, pu, ctx);
    }

    throw E.badGrant();
  });

  // ---------------------------------------------------------------- logout
  app.post('/logout', async (req, reply) => {
    const ctx = ctxOf(req);
    const { user, sessionId } = await requireUser(req);
    const scope = ((req.query ?? {}) as Q).scope ?? 'local';
    await tx(async (c) => {
      if (scope === 'global') await revokeAllSessions(c, user.id);
      else if (scope === 'others') await revokeAllSessions(c, user.id, sessionId);
      else await revokeSession(c, sessionId);
    });
    await audit('logout', ctx, user.id, { scope });
    return reply.code(204).send();
  });

  // ---------------------------------------------------------------- current user
  app.get('/user', async (req) => fullUser((await requireUser(req)).user));

  app.put('/user', async (req) => {
    const ctx = ctxOf(req);
    const { user, sessionId, aal } = await requireUser(req);
    const b = obj(req.body);
    const newEmail = typeof b.email === 'string' && b.email.trim().toLowerCase() !== (user.email ?? '').toLowerCase() ? cleanEmail(b.email) : null;
    const data = cleanMetadata(b.data);
    const min = (await getSettings()).general.min_password_length;
    const password = b.password !== undefined ? cleanPassword(b.password, min) : undefined;
    if (password) await checkPasswordChange(user, sessionId, aal, b.nonce, ctx);
    if (newEmail && aal !== 'aal2') {
      // with 2-step on, a stolen password alone must not be enough to move the account
      const { rows: f } = await pool.query("SELECT 1 FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified' LIMIT 1", [user.id]);
      if (f.length) throw E.insufficientAal();
    }
    if (newEmail) await checkEmailChange(user, newEmail, ctx);
    const hash = password ? await hashPassword(password) : null;
    const updated = await tx(async (c) => {
      const { rows } = await c.query<UserRow>(
        `UPDATE auth.users SET
           encrypted_password = COALESCE($2, encrypted_password),
           raw_user_meta_data = CASE WHEN $3::jsonb IS NULL THEN raw_user_meta_data ELSE raw_user_meta_data || $3::jsonb END,
           updated_at = now()
         WHERE id = $1 RETURNING *`,
        [user.id, hash, data ? JSON.stringify(data) : null],
      );
      if (password) await revokeAllSessions(c, user.id, sessionId); // new password → sign out other devices
      return rows[0]!;
    });
    await audit(password ? 'password_updated' : 'user_updated', ctx, user.id);
    if (newEmail) return fullUser(await requestEmailChange(updated, newEmail, await redirectFrom(req), ctx));
    return fullUser(updated);
  });

  // ---------------------------------------------------------------- re-authentication
  // Emails a 6-digit code ("nonce") that allows a password change when the last sign-in
  // isn't recent. Same as supabase.auth.reauthenticate().
  app.get('/reauthenticate', async (req) => {
    const ctx = ctxOf(req);
    const { user } = await requireUser(req);
    if (!user.email || !user.email_confirmed_at) throw E.validation('A confirmed email is required');
    if (!(await limits.otpCooldown.hit(`reauth:${user.id}`))) throw E.rateLimited();
    if (!(await limits.emailPerAddress.hit(`reauth:${user.id}`))) throw E.rateLimited();
    const { code } = await createOneTimeToken(pool, user.id, 'reauthentication');
    await sendAuthEmail(user.email, 'reauthentication', { Token: code });
    await audit('reauthentication_requested', ctx, user.id);
    return {};
  });

  // ---------------------------------------------------------------- password recovery
  app.post('/recover', async (req) => {
    const ctx = ctxOf(req);
    const b = obj(req.body);
    const email = cleanEmail(b.email);
    const redirect = await redirectFrom(req);
    const pkce = readPkce(b);
    await requireCaptcha(b, ctx.ip);
    if (!(await limits.emailPerIp.hit(`${ctx.ip}`))) throw E.rateLimited();
    if (await limits.emailPerAddress.hit(`recover:${email}`)) {
      background(async () => {
        const user = await findUserByEmail(email);
        if (!user || isBanned(user)) return;
        await sendCodeEmail(user, 'recovery', redirect, pkce);
        await audit('recovery_requested', ctx, user.id);
      });
    }
    return {}; // always the same answer — no account enumeration
  });

  // ---------------------------------------------------------------- resend confirmation
  app.post('/resend', async (req) => {
    const ctx = ctxOf(req);
    const b = obj(req.body);
    if (b.type !== 'signup') throw E.validation('type must be "signup"');
    const email = cleanEmail(b.email);
    const redirect = await redirectFrom(req);
    const pkce = readPkce(b);
    await requireCaptcha(b, ctx.ip);
    if (!(await limits.emailPerIp.hit(`${ctx.ip}`))) throw E.rateLimited();
    if (await limits.emailPerAddress.hit(`confirm:${email}`)) {
      background(async () => {
        const user = await findUserByEmail(email);
        if (!user || user.email_confirmed_at || isBanned(user)) return;
        await sendCodeEmail(user, 'confirmation', redirect, pkce);
        await audit('confirmation_resent', ctx, user.id);
      });
    }
    return {};
  });

  // ---------------------------------------------------------------- verify
  // POST: apps send { type, email, token: "123456" } or { type, token_hash } → session JSON.
  app.post('/verify', async (req) => {
    const ctx = ctxOf(req);
    if (!(await limits.verifyPerIp.hit(`${ctx.ip}`))) throw E.rateLimited();
    const r = await verify(obj(req.body) as { type: unknown }, ctx, false);
    return r.session ?? { msg: r.message };
  });

  // GET: the link in the email → redirect to the app (session in #fragment, or ?code= for PKCE).
  app.get('/verify', async (req, reply) => {
    const ctx = ctxOf(req);
    const q = (req.query ?? {}) as Q;
    const redirect = await safeRedirect(q.redirect_to);
    if (!redirect) throw E.badRedirect();
    const target = new URL(redirect);
    if (!(await limits.verifyPerIp.hit(`${ctx.ip}`))) {
      target.hash = new URLSearchParams({ error: 'too_many_requests', error_code: 'over_request_rate_limit' }).toString();
      return reply.redirect(target.toString(), 303);
    }
    try {
      const r = await verify({ type: q.type, token: q.token }, ctx, true);
      if (r.message) {
        target.hash = new URLSearchParams({ message: r.message }).toString();
      } else if (r.authCode) {
        target.searchParams.set('code', r.authCode);
      } else {
        const s = r.session!;
        target.hash = new URLSearchParams({
          access_token: s.access_token,
          expires_at: String(s.expires_at),
          expires_in: String(s.expires_in),
          refresh_token: s.refresh_token,
          token_type: 'bearer',
          type: r.type,
        }).toString();
      }
    } catch (err) {
      const e = err instanceof AuthError ? err : E.otpExpired();
      target.hash = new URLSearchParams({ error: 'access_denied', error_code: e.errorCode, error_description: e.message }).toString();
    }
    return reply.redirect(target.toString(), 303);
  });
}
