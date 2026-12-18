// Google / Apple sign-in for web apps (redirect flow) + shared account linking.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import { config } from '../config.js';
import { perEnv } from '../env.js';
import { tx, type Tx } from '../db.js';
import { AuthError, E } from '../errors.js';
import { audit, type Ctx } from '../audit.js';
import { limits } from '../ratelimit.js';
import { ctxOf } from '../guards.js';
import { getSettings, safeRedirect } from '../settings.js';
import { PROVIDERS, authorizeUrl, exchangeCode, type Provider, type ProviderUser } from '../providers.js';
import {
  createAuthCode,
  createSession,
  findUserByEmail,
  findUserById,
  isBanned,
  readPkce,
  revokeAllSessions,
  type UserRow,
} from '../users.js';

const stateKey = () => perEnv('oauth-state', (e) => new TextEncoder().encode(e.dataSecret));
const STATE_AUD = 'hse-oauth-state';

// The state is also tied to the browser that started the sign-in: a random value in a short cookie,
// whose hash is inside the state. Someone else's sign-in link (login CSRF) has no matching cookie.
// Each started sign-in has its own cookie (the state's id is in its name), so two tabs don't mix.
const cookieName = (id: string) => `hse-oauth-${id}`;
const sha = (v: string) => createHash('sha256').update(v).digest('base64url');
function readCookie(req: FastifyRequest, id: string): string {
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === cookieName(id)) return v.join('=');
  }
  return '';
}
/** Apple answers with a cross-site form POST: the cookie must be SameSite=None (needs https; localhost counts). */
function cookieFor(req: FastifyRequest, id: string, value: string, maxAge: number): string {
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(':')[0];
  const https = String(req.headers['x-forwarded-proto'] ?? req.protocol) === 'https' || host === 'localhost' || host === '127.0.0.1';
  return `${cookieName(id)}=${value}; Path=/; HttpOnly; Max-Age=${maxAge}; ${https ? 'SameSite=None; Secure' : 'SameSite=Lax'}`;
}
const sameValue = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Finds or creates the user for a provider identity, linking by verified email.
 * Safety: if an UNCONFIRMED password account already holds that email (possible squatting),
 * its password is removed and its sessions revoked before linking.
 */
async function upsertProviderUser(c: Tx, p: Provider, pu: ProviderUser, ctx: Ctx): Promise<UserRow> {
  if (!pu.sub) throw E.badIdToken();
  const identityData = {
    sub: pu.sub,
    email: pu.email,
    email_verified: pu.emailVerified,
    name: pu.name,
    full_name: pu.name,
    avatar_url: pu.picture,
    picture: pu.picture,
    provider_id: pu.sub,
    iss: pu.raw.iss,
  };
  const existing = await c.query<{ user_id: string }>(
    'SELECT user_id FROM auth.identities WHERE provider = $1 AND provider_id = $2 FOR UPDATE',
    [p, pu.sub],
  );
  let user: UserRow | null = null;

  if (existing.rows[0]) {
    user = await findUserById(existing.rows[0].user_id, c);
    await c.query(
      `UPDATE auth.identities SET identity_data = $3, email = $4, last_sign_in_at = now(), updated_at = now()
       WHERE provider = $1 AND provider_id = $2`,
      [p, pu.sub, JSON.stringify(identityData), pu.email],
    );
  } else {
    if (pu.email && pu.emailVerified) user = await findUserByEmail(pu.email, c);
    if (user) {
      if (!user.email_confirmed_at) {
        await c.query('UPDATE auth.users SET encrypted_password = NULL, email_confirmed_at = now() WHERE id = $1', [user.id]);
        await revokeAllSessions(c, user.id);
        await audit('unconfirmed_account_claimed', ctx, user.id, { provider: p });
      }
      await audit('identity_linked', ctx, user.id, { provider: p });
    } else {
      if ((await getSettings()).general.disable_signup) throw E.signupDisabled();
      const emailTaken = pu.email ? !!(await findUserByEmail(pu.email, c)) : false;
      const { rows } = await c.query<UserRow>(
        `INSERT INTO auth.users (email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data)
         VALUES ($1, CASE WHEN $2::boolean THEN now() END, $3, $4) RETURNING *`,
        [
          emailTaken ? null : pu.email,
          pu.emailVerified && !emailTaken,
          JSON.stringify({ provider: p, providers: [p] }),
          JSON.stringify(Object.fromEntries(Object.entries(identityData).filter(([, v]) => v !== null && v !== undefined))),
        ],
      );
      user = rows[0]!;
      await audit('signup', ctx, user.id, { method: p });
    }
    await c.query(
      `INSERT INTO auth.identities (user_id, provider, provider_id, identity_data, email, last_sign_in_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [user.id, p, pu.sub, JSON.stringify(identityData), pu.email],
    );
  }
  if (!user) throw E.userNotFound();
  if (isBanned(user)) throw E.banned();

  const { rows } = await c.query<UserRow>(
    `UPDATE auth.users SET
       last_sign_in_at = now(),
       raw_app_meta_data = jsonb_set(raw_app_meta_data, '{providers}',
         (SELECT to_jsonb(array_agg(DISTINCT x)) FROM jsonb_array_elements_text(
            COALESCE(raw_app_meta_data->'providers', '[]'::jsonb) || to_jsonb($2::text)) AS x))
     WHERE id = $1 RETURNING *`,
    [user.id, p],
  );
  return rows[0]!;
}

/** Native ID-token sign-in (used by POST /token?grant_type=id_token). */
export async function signInWithProvider(p: Provider, pu: ProviderUser, ctx: Ctx) {
  const session = await tx(async (c) => createSession(c, await upsertProviderUser(c, p, pu, ctx), ctx, 'oauth'));
  await audit('login', ctx, session.user.id, { method: p });
  return session;
}

interface State {
  p: Provider;
  r: string;
  n: string; // hash of the browser cookie
  jti?: string; // names that cookie
  cc?: string;
  ccm?: string;
}

function redirectWithError(reply: FastifyReply, to: string, err: unknown, pkce: boolean) {
  const e = err instanceof AuthError ? err : E.providerError('provider');
  const target = new URL(to);
  const params = { error: 'access_denied', error_code: e.errorCode, error_description: e.message };
  if (pkce) for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
  else target.hash = new URLSearchParams(params).toString();
  return reply.redirect(target.toString(), 303);
}

export async function oauthRoutes(app: FastifyInstance): Promise<void> {
  // Step 1: the app sends the browser here → we redirect to Google / Apple.
  app.get('/authorize', async (req, reply) => {
    const ctx = ctxOf(req);
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const p = String(q.provider ?? '') as Provider;
    if (!PROVIDERS.includes(p)) throw E.providerDisabled(String(q.provider ?? ''));
    const redirect = await safeRedirect(q.redirect_to);
    if (!redirect) throw E.badRedirect();
    if (!(await limits.oauthPerIp.hit(`${ctx.ip}`))) throw E.rateLimited();
    const pkce = readPkce(q as Record<string, unknown>);
    const nonce = randomBytes(24).toString('base64url');
    const id = randomBytes(12).toString('base64url');
    const state = await new SignJWT({ p, r: redirect, n: sha(nonce), ...(pkce ? { cc: pkce.challenge, ccm: pkce.method } : {}) })
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience(STATE_AUD)
      .setJti(id)
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(stateKey());
    const to = await authorizeUrl(p, state, q.scopes);
    reply.header('set-cookie', cookieFor(req, id, nonce, 600)); // same 10 minutes as the state
    return reply.redirect(to, 302);
  });

  // Step 2: Google (GET) / Apple (form POST) send the user back here.
  const callback = async (req: import('fastify').FastifyRequest, reply: FastifyReply) => {
    const ctx = ctxOf(req);
    const params = { ...((req.query ?? {}) as Record<string, string>), ...((req.body ?? {}) as Record<string, string>) };
    let state: State;
    try {
      const { payload } = await jwtVerify(String(params.state ?? ''), stateKey(), { audience: STATE_AUD, algorithms: ['HS256'] });
      state = payload as unknown as State;
    } catch {
      throw E.badState();
    }
    const id = String(state.jti ?? ''); // ours: the state is signed
    const nonce = readCookie(req, id);
    reply.header('set-cookie', cookieFor(req, id, '', 0)); // used once
    if (typeof state.n !== 'string' || !nonce || !sameValue(sha(nonce), state.n)) throw E.badState();
    const pkce = !!state.cc;
    // Re-check the redirect in case settings changed since step 1.
    const redirect = await safeRedirect(state.r);
    if (!redirect) throw E.badRedirect();
    if (params.error) {
      return redirectWithError(reply, redirect, new AuthError(400, 'provider_error', String(params.error_description ?? params.error).slice(0, 200)), pkce);
    }
    try {
      if (!params.code || params.code.length > 2048) throw E.badState();
      const pu = await exchangeCode(state.p, params.code);
      // Apple sends the user's name only on the very first sign-in, in a "user" form field.
      if (state.p === 'apple' && !pu.name && params.user) {
        try {
          const n = (JSON.parse(params.user) as { name?: { firstName?: string; lastName?: string } }).name;
          const full = [n?.firstName, n?.lastName].filter(Boolean).join(' ').slice(0, 200);
          if (full) pu.name = full;
        } catch {
          /* ignore */
        }
      }
      const target = new URL(redirect);
      await tx(async (c) => {
        const user = await upsertProviderUser(c, state.p, pu, ctx);
        if (pkce) {
          const code = await createAuthCode(c, user.id, { challenge: state.cc!, method: (state.ccm ?? 's256') as 's256' }, 'oauth');
          target.searchParams.set('code', code);
        } else {
          const s = await createSession(c, user, ctx, 'oauth');
          target.hash = new URLSearchParams({
            access_token: s.access_token,
            expires_at: String(s.expires_at),
            expires_in: String(s.expires_in),
            refresh_token: s.refresh_token,
            token_type: 'bearer',
            provider_token: '',
          }).toString();
        }
        await audit('login', ctx, user.id, { method: state.p, flow: pkce ? 'pkce' : 'implicit' });
      });
      return reply.redirect(target.toString(), 303);
    } catch (err) {
      return redirectWithError(reply, redirect, err, pkce);
    }
  };
  app.get('/callback', callback);
  app.post('/callback', callback);
}
