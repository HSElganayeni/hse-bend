// Admin endpoints — require the service_role key as Bearer token.
// Used by the HSE Dashboard and trusted server-side code only.
import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { config } from '../config.js';
import { pool, tx } from '../db.js';
import { hashPassword } from '../crypto.js';
import { E, isEmailTaken } from '../errors.js';
import { audit } from '../audit.js';
import { keyList, rotate } from '../signing.js';
import { ctxOf, requireServiceRole } from '../guards.js';
import { cleanEmail, cleanMetadata, cleanPassword, obj } from '../validate.js';
import { fullUser, publicUser, revokeAllSessions, type UserRow } from '../users.js';
import { getPublicSettings, getSettings, saveSection } from '../settings.js';
import { sendAuthEmail, sendCustomEmail } from '../mailer.js';
import type { TemplateKind } from '../templates.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidParam(params: unknown): string {
  const id = (params as { id?: string }).id ?? '';
  if (!UUID_RE.test(id)) throw E.userNotFound();
  return id;
}

/** "none" → unban, "24h" → banned for 24 hours. */
function banUntil(v: unknown): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === 'none') return null;
  const m = typeof v === 'string' ? /^(\d{1,6})h$/.exec(v) : null;
  if (!m) throw E.validation('ban_duration must be "none" or like "24h"');
  return new Date(Date.now() + Number(m[1]) * 3_600_000);
}

function internalEmailKeyOk(req: FastifyRequest): boolean {
  const want = config.internalEmailKey;
  const got = req.headers['x-hse-internal-key'];
  if (!want || want.length < 32 || typeof got !== 'string' || got.length !== want.length) return false;
  return timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', async (req) => {
    // The messaging service sends emails with its own narrow key (it never gets the service key).
    if (req.routeOptions.url === '/admin/email' && internalEmailKeyOk(req)) return;
    return requireServiceRole(req);
  });

  app.get('/admin/users', async (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const page = Math.max(1, Number.parseInt(q.page ?? '1', 10) || 1);
    const perPage = Math.min(100, Math.max(1, Number.parseInt(q.per_page ?? '50', 10) || 50));
    const [{ rows }, count] = await Promise.all([
      pool.query<UserRow>('SELECT * FROM auth.users ORDER BY created_at DESC LIMIT $1 OFFSET $2', [
        perPage,
        (page - 1) * perPage,
      ]),
      pool.query<{ n: string }>('SELECT count(*)::text AS n FROM auth.users'),
    ]);
    const ids = rows.map((r) => r.id);
    const [providers, mfa] = await Promise.all([
      pool.query<{ user_id: string; provider: string }>('SELECT user_id, provider FROM auth.identities WHERE user_id = ANY($1)', [ids]),
      pool.query<{ user_id: string }>("SELECT user_id FROM auth.mfa_factors WHERE status = 'verified' AND user_id = ANY($1)", [ids]),
    ]);
    const withMfa = new Set(mfa.rows.map((r) => r.user_id));
    return {
      users: rows.map((u) => ({
        ...publicUser(u),
        providers: [
          ...(u.encrypted_password ? ['email'] : []),
          ...providers.rows.filter((p) => p.user_id === u.id).map((p) => p.provider),
        ],
        mfa_enabled: withMfa.has(u.id),
      })),
      total: Number(count.rows[0]!.n),
      page,
      per_page: perPage,
    };
  });

  app.get('/admin/users/:id', async (req) => {
    const { rows } = await pool.query<UserRow>('SELECT * FROM auth.users WHERE id = $1', [uuidParam(req.params)]);
    if (!rows[0]) throw E.userNotFound();
    return fullUser(rows[0]);
  });

  // Turn off a user's 2-step verification (e.g. they lost access to their email).
  app.delete('/admin/users/:id/factors', async (req) => {
    const id = uuidParam(req.params);
    await pool.query('DELETE FROM auth.mfa_factors WHERE user_id = $1', [id]);
    await pool.query("UPDATE auth.sessions SET aal = 'aal1' WHERE user_id = $1", [id]);
    await audit('admin_mfa_reset', ctxOf(req), id);
    return {};
  });

  // ---------------------------------------------------------------- settings (dashboard)
  app.get('/admin/settings', async () => getPublicSettings());

  // ---------------------------------------------------------------- signing keys (dashboard: API & Settings → Secret key)
  app.get('/admin/signing-keys', async () => ({ keys: await keyList() }));
  app.post('/admin/signing-keys/rotate', async (req) => {
    const keys = await rotate();
    await audit('signing_key_rotated', ctxOf(req), null, {});
    return { keys };
  });

  app.put('/admin/settings/:section', async (req) => {
    const section = (req.params as { section: string }).section;
    const value = validateSection(section, obj(req.body));
    if (section === 'captcha' && (value.provider === 'turnstile' || value.provider === 'hcaptcha')) {
      // Turning it on without keys would block every sign-up and sign-in.
      const hasSecret = typeof value.secret === 'string' ? !!value.secret : value.secret !== null && !!(await getSettings()).captcha.secret;
      if (!value.site_key || !hasSecret) throw E.validation('Add the site key and the secret key first');
    }
    await saveSection(section as never, value);
    await audit('admin_settings_updated', ctxOf(req), null, { section });
    return getPublicSettings();
  });

  app.post('/admin/settings/test-email', async (req) => {
    const b = obj(req.body);
    const to = cleanEmail(b.to);
    const kind = (['confirmation', 'recovery', 'magic_link', 'mfa_code', 'reauthentication', 'email_change'].includes(String(b.template)) ? b.template : 'magic_link') as TemplateKind;
    try {
      await sendAuthEmail(to, kind, {
        Token: '123456',
        TokenHash: 'test-token-hash',
        ConfirmationURL: 'https://example.com/test-link',
        RedirectTo: 'https://example.com',
      });
    } catch (e) {
      throw E.validation(`Email failed: ${(e as Error).message}`.slice(0, 300));
    }
    await audit('admin_test_email', ctxOf(req), null, { to, template: kind });
    return { ok: true };
  });

  // Used by the messaging service (service key only): any email with the project's SMTP settings.
  app.post('/admin/email', async (req) => {
    const b = obj(req.body);
    const to = cleanEmail(b.to);
    const subject = typeof b.subject === 'string' ? b.subject.replace(/[\r\n]+/g, ' ').trim() : '';
    const html = typeof b.html === 'string' && b.html ? b.html : null;
    const text = typeof b.text === 'string' && b.text ? b.text : null;
    if (!subject || subject.length > 300) throw E.validation('subject: 1 to 300 characters');
    if (!html && !text) throw E.validation('give html or text');
    if ((html?.length ?? 0) > 500_000 || (text?.length ?? 0) > 200_000) throw E.validation('email too long');
    try {
      const id = await sendCustomEmail(to, subject, html, text);
      return { ok: true, id };
    } catch (e) {
      // the mail server refused or could not be reached: reported (not thrown) so the caller can retry
      return { ok: false, error: `${(e as Error).message}`.slice(0, 300) };
    }
  });

  app.post('/admin/users', async (req) => {
    const b = obj(req.body);
    const email = cleanEmail(b.email);
    const hash = b.password !== undefined ? await hashPassword(cleanPassword(b.password)) : null;
    const userMeta = cleanMetadata(b.user_metadata) ?? {};
    const appMeta = { provider: 'email', providers: ['email'], ...(cleanMetadata(b.app_metadata) ?? {}) };

    const { rows } = await pool.query<UserRow>(
      `INSERT INTO auth.users (email, encrypted_password, raw_user_meta_data, raw_app_meta_data, email_confirmed_at)
       VALUES ($1, $2, $3, $4, CASE WHEN $5::boolean THEN now() END)
       ON CONFLICT ((lower(email))) DO NOTHING RETURNING *`,
      [email, hash, JSON.stringify(userMeta), JSON.stringify(appMeta), b.email_confirm === true],
    );
    if (!rows[0]) throw E.userExists();
    await audit('admin_user_created', ctxOf(req), rows[0].id);
    return publicUser(rows[0]);
  });

  app.put('/admin/users/:id', async (req) => {
    const id = uuidParam(req.params);
    const b = obj(req.body);
    const hash = b.password !== undefined ? await hashPassword(cleanPassword(b.password)) : null;
    const userMeta = cleanMetadata(b.user_metadata);
    const appMeta = cleanMetadata(b.app_metadata);
    const ban = banUntil(b.ban_duration);
    const confirm = b.email_confirm === true;
    const email = b.email !== undefined ? cleanEmail(b.email) : null;

    const user = await tx(async (c) => {
      if (email) {
        // an admin sets the address directly (no confirmation emails), like Supabase's updateUserById
        const taken = await c.query('SELECT 1 FROM auth.users WHERE lower(email) = $1 AND id <> $2', [email, id]);
        if (taken.rows.length) throw E.emailExists();
        await c.query(
          `UPDATE auth.users SET email = $2, email_change = NULL, email_change_sent_at = NULL, email_change_confirm_status = 0,
             email_confirmed_at = CASE WHEN lower(email) = $2 THEN email_confirmed_at ELSE NULL END
           WHERE id = $1`,
          [id, email],
        );
        await c.query(
          `UPDATE auth.identities SET email = $2, identity_data = identity_data || jsonb_build_object('email', $2::text), updated_at = now()
           WHERE user_id = $1 AND provider = 'email'`,
          [id, email],
        );
      }
      const { rows } = await c.query<UserRow>(
        `UPDATE auth.users SET
           encrypted_password = COALESCE($2, encrypted_password),
           raw_user_meta_data = CASE WHEN $3::jsonb IS NULL THEN raw_user_meta_data ELSE raw_user_meta_data || $3::jsonb END,
           raw_app_meta_data  = CASE WHEN $4::jsonb IS NULL THEN raw_app_meta_data  ELSE raw_app_meta_data  || $4::jsonb END,
           banned_until       = CASE WHEN $5::boolean THEN $6::timestamptz ELSE banned_until END,
           email_confirmed_at = CASE WHEN $7::boolean THEN COALESCE(email_confirmed_at, now()) ELSE email_confirmed_at END,
           updated_at = now()
         WHERE id = $1 RETURNING *`,
        [
          id,
          hash,
          userMeta ? JSON.stringify(userMeta) : null,
          appMeta ? JSON.stringify(appMeta) : null,
          ban !== undefined,
          ban ?? null,
          confirm,
        ],
      );
      if (!rows[0]) throw E.userNotFound();
      if (hash || ban) await revokeAllSessions(c, id); // new password or ban → sign out everywhere
      return rows[0];
    }).catch((e) => {
      throw isEmailTaken(e) ? E.emailExists() : e;
    });
    await audit('admin_user_updated', ctxOf(req), id, {
      password_changed: !!hash,
      ban_duration: b.ban_duration ?? null,
      email_confirmed: confirm,
      email_changed: !!email,
    });
    return publicUser(user);
  });

  app.delete('/admin/users/:id', async (req) => {
    const id = uuidParam(req.params);
    const { rowCount } = await pool.query('DELETE FROM auth.users WHERE id = $1', [id]);
    if (!rowCount) throw E.userNotFound();
    await audit('admin_user_deleted', ctxOf(req), id);
    return {};
  });

  app.get('/admin/audit', async (req) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const limit = Math.min(500, Math.max(1, Number.parseInt(q.limit ?? '100', 10) || 100));
    const userId = q.user_id && UUID_RE.test(q.user_id) ? q.user_id : null;
    const { rows } = await pool.query(
      `SELECT id, user_id, action, host(ip) AS ip, user_agent, details, created_at
       FROM auth.audit_log WHERE ($1::uuid IS NULL OR user_id = $1::uuid)
       ORDER BY created_at DESC LIMIT $2`,
      [userId, limit],
    );
    return { events: rows };
  });
}

// ---------------------------------------------------------------- settings validation
const str = (v: unknown, max: number, name: string): string => {
  if (v === undefined || v === null) return '';
  if (typeof v !== 'string' || v.length > max) throw E.validation(`${name} is invalid`);
  return v.trim();
};
const bool = (v: unknown) => v === true;
const list = (v: unknown, name: string): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > 50 || v.some((x) => typeof x !== 'string' || x.length > 500)) throw E.validation(`${name} is invalid`);
  return (v as string[]).map((x) => x.trim()).filter(Boolean);
};
const intIn = (v: unknown, min: number, max: number, name: string): number => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw E.validation(`${name} must be between ${min} and ${max}`);
  return n;
};
const isUrl = (u: string) => {
  try {
    return !!new URL(u).protocol;
  } catch {
    return false;
  }
};

function validateSection(section: string, b: Record<string, unknown>): Record<string, unknown> {
  switch (section) {
    case 'general': {
      const site = str(b.site_url, 500, 'Site URL');
      if (!/^https?:\/\//.test(site)) throw E.validation('Site URL must start with http:// or https://');
      const urls = list(b.redirect_urls, 'Redirect URLs');
      for (const u of urls) if (!isUrl(u.replace(/\/\*\*$/, ''))) throw E.validation(`Not a valid URL: ${u}`);
      return {
        site_url: site.replace(/\/$/, ''),
        redirect_urls: urls,
        require_email_confirm: bool(b.require_email_confirm),
        disable_signup: bool(b.disable_signup),
        min_password_length: intIn(b.min_password_length, 8, 128, 'Minimum password length'),
        otp_expiry_minutes: intIn(b.otp_expiry_minutes, 1, 1440, 'Code expiry (minutes)'),
        secure_email_change: b.secure_email_change === undefined ? true : bool(b.secure_email_change),
      };
    }
    case 'smtp': {
      const host = str(b.host, 253, 'Host');
      if (host && !/^[a-z0-9.-]+$/i.test(host)) throw E.validation('Host must be a hostname like mail.example.com');
      const from = str(b.from, 254, 'Sender email');
      if (host && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(from)) throw E.validation('Sender email is required');
      return {
        host,
        port: intIn(b.port ?? 587, 1, 65535, 'Port'),
        secure: bool(b.secure),
        user: str(b.user, 254, 'Username'),
        pass: b.pass === null ? null : str(b.pass, 500, 'Password'),
        from,
        from_name: str(b.from_name, 100, 'Sender name'),
      };
    }
    case 'google': {
      const ids = list(b.client_ids, 'Client IDs');
      if (bool(b.enabled) && !ids.length) throw E.validation('Add at least one Google client ID');
      return {
        enabled: bool(b.enabled),
        client_ids: ids,
        client_secret: b.client_secret === null ? null : str(b.client_secret, 500, 'Client secret'),
      };
    }
    case 'apple': {
      const key = b.private_key === null ? null : str(b.private_key, 5000, 'Private key');
      if (key && !key.includes('BEGIN PRIVATE KEY')) throw E.validation('Paste the full contents of the .p8 key file');
      const team = str(b.team_id, 20, 'Team ID');
      const kid = str(b.key_id, 20, 'Key ID');
      const services = str(b.services_id, 200, 'Services ID');
      const bundles = list(b.bundle_ids, 'Bundle IDs');
      if (bool(b.enabled) && !services && !bundles.length) throw E.validation('Add a Services ID (web) or a Bundle ID (iOS app)');
      return { enabled: bool(b.enabled), services_id: services, bundle_ids: bundles, team_id: team, key_id: kid, private_key: key };
    }
    case 'templates': {
      const out: Record<string, unknown> = {};
      for (const k of ['confirmation', 'recovery', 'magic_link', 'mfa_code', 'reauthentication', 'email_change']) {
        const t = b[k] as { subject?: unknown; html?: unknown } | undefined;
        if (!t) continue;
        out[k] = { subject: str(t.subject, 200, 'Subject'), html: str(t.html, 50_000, 'Email body') };
      }
      return out;
    }
    case 'captcha': {
      const provider = String(b.provider ?? 'off');
      if (!['off', 'altcha', 'turnstile', 'hcaptcha'].includes(provider)) throw E.validation('Unknown spam protection provider');
      const siteKey = str(b.site_key, 200, 'Site key');
      const secret = b.secret === null ? null : str(b.secret, 500, 'Secret key');
      return {
        provider,
        site_key: siteKey,
        secret,
        altcha_difficulty: intIn(b.altcha_difficulty ?? 50_000, 1_000, 1_000_000, 'Difficulty'),
      };
    }
    default:
      throw E.validation('Unknown settings section');
  }
}
