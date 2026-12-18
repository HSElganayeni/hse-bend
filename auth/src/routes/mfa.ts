// 2-step verification (Supabase MFA API shape: /factors …): email codes, or an authenticator
// app (TOTP: Google Authenticator, 1Password, Authy…).
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pool, tx } from '../db.js';
import QRCode from 'qrcode';
import { codeHash, decryptSecret, encryptSecret, randomCode, safeEqual } from '../crypto.js';
import { matchStep, newSecret, otpauthUri } from '../totp.js';
import { E } from '../errors.js';
import { audit } from '../audit.js';
import { sendAuthEmail } from '../mailer.js';
import { limits } from '../ratelimit.js';
import { ctxOf, requireUser } from '../guards.js';
import { getSettings } from '../settings.js';
import { obj } from '../validate.js';
import { buildSession, issueRefreshToken, MAX_CODE_ATTEMPTS } from '../users.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Factor {
  id: string;
  user_id: string;
  factor_type: string;
  status: 'verified' | 'unverified';
  friendly_name: string | null;
  secret_enc: string | null;
  last_step: string | null; // bigint
  created_at: Date;
  updated_at: Date;
}

async function ownFactor(userId: string, id: unknown): Promise<Factor> {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw E.mfaNotFound();
  const { rows } = await pool.query<Factor>('SELECT * FROM auth.mfa_factors WHERE id = $1 AND user_id = $2', [id, userId]);
  if (!rows[0]) throw E.mfaNotFound();
  return rows[0];
}

async function hasVerifiedFactor(userId: string): Promise<boolean> {
  const { rows } = await pool.query("SELECT 1 FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified' LIMIT 1", [userId]);
  return rows.length > 0;
}

const MAX_FACTORS = 10;

/** Name shown in the authenticator app: the site's host (e.g. "myshop.com"). */
async function defaultIssuer(): Promise<string> {
  try {
    return new URL((await getSettings()).general.site_url).host || 'HSE';
  } catch {
    return 'HSE';
  }
}

export async function mfaRoutes(app: FastifyInstance): Promise<void> {
  // Enroll: email codes, or an authenticator app (TOTP). Active after the first good code.
  app.post('/factors', async (req) => {
    const ctx = ctxOf(req);
    const { user, aal } = await requireUser(req);
    const b = obj(req.body);
    if (b.factor_type !== 'email' && b.factor_type !== 'totp') throw E.validation('factor_type must be "totp" or "email"');
    if ((await hasVerifiedFactor(user.id)) && aal !== 'aal2') throw E.insufficientAal();
    const name = typeof b.friendly_name === 'string' && b.friendly_name.trim() ? b.friendly_name.trim().slice(0, 100) : null;

    if (b.factor_type === 'email') {
      if (!user.email || !user.email_confirmed_at) throw E.validation('Confirm your email before turning on 2-step verification');
      const { rows: existing } = await pool.query<Factor>("SELECT * FROM auth.mfa_factors WHERE user_id = $1 AND factor_type = 'email'", [user.id]);
      if (existing.some((f) => f.status === 'verified')) throw E.validation('Email 2-step verification is already on');
      await pool.query("DELETE FROM auth.mfa_factors WHERE user_id = $1 AND factor_type = 'email' AND status = 'unverified'", [user.id]);
      const { rows } = await pool.query<Factor>(
        "INSERT INTO auth.mfa_factors (user_id, factor_type, friendly_name) VALUES ($1, 'email', $2) RETURNING *",
        [user.id, name ?? 'Email'],
      );
      await audit('mfa_enrolled', ctx, user.id, { type: 'email' });
      return { id: rows[0]!.id, type: 'email', friendly_name: rows[0]!.friendly_name, email: user.email };
    }

    // TOTP: a new secret, shown once as a QR code + text (the app keeps it; we keep it encrypted)
    const result = await tx(async (c) => {
      await c.query("DELETE FROM auth.mfa_factors WHERE user_id = $1 AND factor_type = 'totp' AND status = 'unverified'", [user.id]);
      const { rows: mine } = await c.query<{ friendly_name: string | null }>('SELECT friendly_name FROM auth.mfa_factors WHERE user_id = $1', [user.id]);
      if (mine.length >= MAX_FACTORS) return { error: E.validation(`At most ${MAX_FACTORS} 2-step methods per user`) };
      if (name && mine.some((f) => f.friendly_name === name)) return { error: E.mfaNameTaken(name) };
      const secret = newSecret();
      const { rows } = await c.query<Factor>(
        "INSERT INTO auth.mfa_factors (user_id, factor_type, friendly_name, secret_enc) VALUES ($1, 'totp', $2, $3) RETURNING *",
        [user.id, name, encryptSecret(secret)],
      );
      return { factor: rows[0]!, secret };
    });
    if ('error' in result) throw result.error;
    const issuer = typeof b.issuer === 'string' && b.issuer.trim() ? b.issuer.trim().slice(0, 60) : await defaultIssuer();
    const uri = otpauthUri(result.secret, user.email ?? user.id, issuer);
    const svg = await QRCode.toString(uri, { type: 'svg', margin: 1 });
    await audit('mfa_enrolled', ctx, user.id, { type: 'totp' });
    return {
      id: result.factor.id,
      type: 'totp',
      friendly_name: result.factor.friendly_name ?? '',
      totp: { qr_code: `data:image/svg+xml;utf-8,${svg}`, secret: result.secret, uri },
    };
  });

  // Challenge: email a fresh 6-digit code.
  app.post('/factors/:id/challenge', async (req) => {
    const ctx = ctxOf(req);
    const { user } = await requireUser(req);
    const factor = await ownFactor(user.id, (req.params as { id?: string }).id);
    if (factor.factor_type === 'totp') {
      // nothing is sent, so not the email limit; guesses are limited by mfaVerify and per-challenge attempts
      if (!(await limits.mfaTotpChallenge.hit(user.id))) throw E.rateLimited();
      const { rows } = await pool.query<{ id: string; expires_at: Date }>(
        `INSERT INTO auth.mfa_challenges (factor_id, code_hash, expires_at) VALUES ($1, '', now() + interval '5 minutes') RETURNING id, expires_at`,
        [factor.id],
      );
      return { id: rows[0]!.id, type: 'totp', expires_at: Math.floor(rows[0]!.expires_at.getTime() / 1000) };
    }
    if (!(await limits.mfaChallenge.hit(user.id))) throw E.rateLimited();
    const minutes = Math.min((await getSettings()).general.otp_expiry_minutes, 15);
    const id = randomUUID();
    const code = randomCode();
    const { rows } = await pool.query<{ expires_at: Date }>(
      `INSERT INTO auth.mfa_challenges (id, factor_id, code_hash, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(mins => $4)) RETURNING expires_at`,
      [id, factor.id, codeHash(`mfa:${factor.id}:${id}`, code), minutes],
    );
    await sendAuthEmail(user.email!, 'mfa_code', { Token: code });
    await audit('mfa_challenge_sent', ctx, user.id);
    return { id, type: 'email', expires_at: Math.floor(rows[0]!.expires_at.getTime() / 1000) };
  });

  // Verify: correct code → this session becomes aal2 (fresh tokens returned).
  app.post('/factors/:id/verify', async (req) => {
    const ctx = ctxOf(req);
    const { user, sessionId } = await requireUser(req);
    const factor = await ownFactor(user.id, (req.params as { id?: string }).id);
    const b = obj(req.body);
    const challengeId = typeof b.challenge_id === 'string' ? b.challenge_id : '';
    const code = typeof b.code === 'string' ? b.code.trim() : '';
    if (!UUID_RE.test(challengeId)) throw E.mfaChallengeExpired();
    if (!(await limits.mfaVerify.hit(user.id))) throw E.rateLimited();

    const result = await tx(async (c) => {
      const { rows } = await c.query<{ id: string; code_hash: string; attempts: number; expired: boolean; verified_at: Date | null }>(
        `SELECT id, code_hash, attempts, expires_at <= now() AS expired, verified_at
         FROM auth.mfa_challenges WHERE id = $1 AND factor_id = $2 FOR UPDATE`,
        [challengeId, factor.id],
      );
      const ch = rows[0];
      if (!ch || ch.expired || ch.verified_at || ch.attempts >= MAX_CODE_ATTEMPTS) return { error: E.mfaChallengeExpired() };
      let step: number | null = null;
      if (factor.factor_type === 'totp') {
        // the factor row is locked so two requests can't use the same code
        const { rows: f } = await c.query<{ secret_enc: string | null; last_step: string | null }>(
          'SELECT secret_enc, last_step FROM auth.mfa_factors WHERE id = $1 FOR UPDATE',
          [factor.id],
        );
        const secret = f[0]?.secret_enc ? decryptSecret(f[0].secret_enc) : '';
        step = secret ? matchStep(secret, code, f[0]!.last_step === null ? null : Number(f[0]!.last_step)) : null;
      }
      const good = factor.factor_type === 'totp' ? step !== null : /^\d{6}$/.test(code) && safeEqual(codeHash(`mfa:${factor.id}:${ch.id}`, code), ch.code_hash);
      if (!good) {
        await c.query('UPDATE auth.mfa_challenges SET attempts = attempts + 1 WHERE id = $1', [ch.id]);
        return { error: E.mfaBadCode() };
      }
      await c.query('UPDATE auth.mfa_challenges SET verified_at = now() WHERE id = $1', [ch.id]);
      await c.query("UPDATE auth.mfa_factors SET status = 'verified', last_step = COALESCE($2, last_step), updated_at = now() WHERE id = $1", [
        factor.id,
        step,
      ]);
      await c.query(
        `UPDATE auth.sessions SET aal = 'aal2',
           amr = amr || jsonb_build_array(jsonb_build_object('method', $2::text, 'timestamp', extract(epoch from now())::bigint))
         WHERE id = $1`,
        [sessionId, factor.factor_type === 'totp' ? 'totp' : 'mfa/email'],
      );
      // Rotate refresh tokens for this session so the upgraded session gets fresh ones.
      await c.query('UPDATE auth.refresh_tokens SET revoked = true WHERE session_id = $1 AND NOT revoked', [sessionId]);
      const refresh = await issueRefreshToken(c, user.id, sessionId);
      return { session: await buildSession(c, user, sessionId, refresh), firstTime: factor.status !== 'verified' };
    });
    if ('error' in result && result.error) {
      await audit('mfa_verify_failed', ctx, user.id);
      throw result.error;
    }
    const ok = result as { session: unknown; firstTime: boolean };
    await audit(ok.firstTime ? 'mfa_activated' : 'mfa_verified', ctx, user.id);
    return ok.session;
  });

  // Unenroll: turning 2-step off needs a session that already passed it.
  app.delete('/factors/:id', async (req) => {
    const ctx = ctxOf(req);
    const { user, aal } = await requireUser(req);
    const factor = await ownFactor(user.id, (req.params as { id?: string }).id);
    if (factor.status === 'verified' && aal !== 'aal2') throw E.insufficientAal();
    await tx(async (c) => {
      await c.query('DELETE FROM auth.mfa_factors WHERE id = $1', [factor.id]);
      const { rows } = await c.query("SELECT 1 FROM auth.mfa_factors WHERE user_id = $1 AND status = 'verified' LIMIT 1", [user.id]);
      if (!rows.length) await c.query("UPDATE auth.sessions SET aal = 'aal1' WHERE user_id = $1", [user.id]);
    });
    await audit('mfa_unenrolled', ctx, user.id);
    return { id: factor.id };
  });
}
