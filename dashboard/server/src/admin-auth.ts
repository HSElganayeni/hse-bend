// Dashboard admin login: first-run setup code, password login, 2-step (authenticator app),
// cookie sessions, the admin's own account (password, 2-step, recovery codes), and the other admins
// (Settings → Admins: invite / password links, 2-step off, remove).
import { hash, verify } from '@node-rs/argon2';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { config } from './config.js';
import { hashRecovery, matchStep, newRecoveryCodes, newSecret, open, otpauthUri, seal } from './totp.js';
import { controlPool as pool } from './db.js'; // server-wide (docs/TECHNICAL.md)
import { bad, tooMany, unauthorized } from './errors.js';

const COOKIE = 'hse_session';
// Plain addresses only (same rule as HSE Auth).
const EMAIL_RE =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
const ARGON = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const DUMMY = await hash(randomBytes(16).toString('hex'), ARGON);

export interface Admin {
  id: string;
  email: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    admin?: Admin;
  }
}

// ---- one-time setup code (printed in the log until the first admin exists) ----
let setupCode: string | null = null;

export async function needsSetup(): Promise<boolean> {
  const { rows } = await pool.query('SELECT 1 FROM hse_dashboard.admins LIMIT 1');
  return rows.length === 0;
}

export async function printSetupCodeIfNeeded(log: (m: string) => void): Promise<void> {
  if (!(await needsSetup())) return;
  setupCode = randomBytes(9).toString('base64url');
  log(`\n\n  HSE - BEnd first-run SETUP CODE: ${setupCode}\n  Open the dashboard in your browser and use this code to create the admin account.\n`);
}

// ---- simple in-memory throttle for login ----
const fails = new Map<string, { n: number; until: number }>();
function throttled(key: string): boolean {
  const e = fails.get(key);
  return !!e && e.until > Date.now() && e.n >= 5;
}
function fail(key: string): void {
  if (fails.size > 10_000) for (const [k, v] of fails) if (v.until < Date.now()) fails.delete(k);
  const e = fails.get(key);
  if (!e || e.until < Date.now()) fails.set(key, { n: 1, until: Date.now() + 15 * 60_000 });
  else e.n++;
}

export async function logActivity(req: FastifyRequest, action: string, target: string | null = null): Promise<void> {
  await pool
    .query('INSERT INTO hse_dashboard.activity (admin_id, action, target, ip) VALUES ($1, $2, $3, $4)', [
      req.admin?.id ?? null,
      action,
      target,
      req.ip || null,
    ])
    .catch(() => {});
}

async function startSession(req: FastifyRequest, reply: FastifyReply, adminId: string): Promise<void> {
  const token = randomBytes(32).toString('base64url');
  await pool.query(
    `INSERT INTO hse_dashboard.sessions (token_hash, admin_id, ip, user_agent, expires_at)
     VALUES ($1, $2, $3, $4, now() + make_interval(hours => $5))`,
    [sha256(token), adminId, req.ip || null, String(req.headers['user-agent'] ?? '').slice(0, 300), config.sessionHours],
  );
  reply.setCookie(COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'strict',
    // Only over HTTPS. In production the dashboard is reached through an SSH tunnel at
    // http://localhost (encrypted by SSH), where some browsers (Safari) refuse Secure cookies.
    secure: req.protocol === 'https',
    maxAge: config.sessionHours * 3600,
  });
}

function validEmail(v: unknown): string {
  if (typeof v !== 'string' || !EMAIL_RE.test(v.trim().toLowerCase()) || v.length > 254) {
    throw bad('Enter a valid email');
  }
  return v.trim().toLowerCase();
}

/** Loads the admin from the session cookie (if any). */
export async function loadAdmin(req: FastifyRequest): Promise<void> {
  const token = req.cookies[COOKIE];
  if (!token) return;
  const { rows } = await pool.query<Admin>(
    `SELECT a.id, a.email FROM hse_dashboard.sessions s JOIN hse_dashboard.admins a ON a.id = s.admin_id
     WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [sha256(token)],
  );
  if (rows[0]) req.admin = rows[0];
}

export function requireAdmin(req: FastifyRequest): Admin {
  if (!req.admin) throw unauthorized();
  return req.admin;
}

/**
 * Checks a 6-digit code from the authenticator app (each works once) or, if allowed, a one-time
 * recovery code (used up). Returns what was used, or null.
 */
async function useSecondFactor(adminId: string, code: string, allowRecovery = true): Promise<'app' | 'recovery' | null> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const { rows } = await c.query(
      'SELECT totp_secret_enc, totp_last_step, recovery_codes FROM hse_dashboard.admins WHERE id = $1 FOR UPDATE',
      [adminId],
    );
    const r = rows[0];
    if (!r?.totp_secret_enc) return null;
    if (/^\d{6}$/.test(code)) {
      const step = matchStep(open(r.totp_secret_enc), code, r.totp_last_step === null ? null : Number(r.totp_last_step));
      if (step === null) return null;
      await c.query('UPDATE hse_dashboard.admins SET totp_last_step = $2 WHERE id = $1', [adminId, step]);
      await c.query('COMMIT');
      return 'app';
    }
    if (!allowRecovery || code.length < 8 || code.length > 20) return null;
    const h = hashRecovery(code);
    if (!(r.recovery_codes as string[]).includes(h)) return null;
    await c.query('UPDATE hse_dashboard.admins SET recovery_codes = array_remove(recovery_codes, $2) WHERE id = $1', [adminId, h]);
    await c.query('COMMIT');
    return 'recovery';
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
  }
}

async function checkPassword(req: FastifyRequest, adminId: string, given: unknown): Promise<void> {
  if (throttled(`pw:${adminId}`)) throw tooMany();
  const { rows } = await pool.query('SELECT password_hash FROM hse_dashboard.admins WHERE id = $1', [adminId]);
  const ok = await verify(rows[0]?.password_hash ?? DUMMY, typeof given === 'string' ? given.slice(0, 128) : '').catch(() => false);
  if (!ok) {
    fail(`pw:${adminId}`);
    throw bad('Your current password is not right');
  }
}

/** Signs out every other browser of this admin (after a password or 2-step change). */
async function endOtherSessions(req: FastifyRequest, adminId: string): Promise<void> {
  await pool.query('DELETE FROM hse_dashboard.sessions WHERE admin_id = $1 AND token_hash <> $2', [
    adminId,
    sha256(req.cookies[COOKIE] ?? ''),
  ]);
}

export async function adminAuthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/session', async (req) => ({
    admin: req.admin ?? null,
    needsSetup: await needsSetup(),
    // the first project's name as set in Project settings (the install's name until renamed)
    projectName: await pool
      .query<{ name: string }>(
        `SELECT p.name FROM hse_platform.projects p JOIN hse_platform.environments e ON e.project_id = p.id WHERE e.is_default LIMIT 1`,
      )
      .then((r) => r.rows[0]?.name || config.projectName)
      .catch(() => config.projectName),
    product: { name: config.productName, version: config.productVersion },
  }));

  app.post('/api/setup', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (!(await needsSetup())) throw bad('Setup is already complete');
    if (throttled(`setup:${req.ip}`)) throw tooMany();
    const code = typeof b.code === 'string' ? b.code.trim() : '';
    const ok =
      !!setupCode && code.length === setupCode.length && timingSafeEqual(Buffer.from(code), Buffer.from(setupCode));
    if (!ok) {
      fail(`setup:${req.ip}`);
      throw bad('Invalid setup code — check: docker compose logs dashboard');
    }
    const email = validEmail(b.email);
    const password = typeof b.password === 'string' ? b.password : '';
    if (password.length < 12) throw bad('Admin password must be at least 12 characters');
    if (password.length > 128) throw bad('Password is too long');

    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO hse_dashboard.admins (email, password_hash) VALUES ($1, $2) RETURNING id',
      [email, await hash(password, ARGON)],
    );
    setupCode = null;
    await startSession(req, reply, rows[0]!.id);
    req.admin = { id: rows[0]!.id, email };
    await logActivity(req, 'admin_created', email);
    return { ok: true };
  });

  app.post('/api/login', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const email = validEmail(b.email);
    const password = typeof b.password === 'string' ? b.password.slice(0, 128) : '';
    if (throttled(`ip:${req.ip}`) || throttled(`email:${email}`)) throw tooMany();

    const { rows } = await pool.query<{ id: string; password_hash: string; two_step: boolean }>(
      'SELECT id, password_hash, totp_enabled_at IS NOT NULL AS two_step FROM hse_dashboard.admins WHERE lower(email) = $1',
      [email],
    );
    const row = rows[0];
    const ok = await verify(row?.password_hash ?? DUMMY, password).catch(() => false);
    if (!row || !ok) {
      fail(`ip:${req.ip}`);
      fail(`email:${email}`);
      await logActivity(req, 'login_failed', email);
      throw bad('Invalid email or password');
    }
    fails.delete(`email:${email}`);
    if (row.two_step) {
      // Password right: now the code from the authenticator app (5 minutes, 5 tries). No session yet.
      const ticket = randomBytes(32).toString('base64url');
      await pool.query('DELETE FROM hse_dashboard.login_challenges WHERE expires_at < now()');
      await pool.query(
        `INSERT INTO hse_dashboard.login_challenges (token_hash, admin_id, expires_at) VALUES ($1, $2, now() + interval '5 minutes')`,
        [sha256(ticket), row.id],
      );
      return { twoStep: true, ticket };
    }
    await pool.query('UPDATE hse_dashboard.admins SET last_login_at = now() WHERE id = $1', [row.id]);
    await startSession(req, reply, row.id);
    req.admin = { id: row.id, email };
    await logActivity(req, 'login');
    return { ok: true };
  });

  app.post('/api/login/2step', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const ticket = typeof b.ticket === 'string' ? b.ticket : '';
    const code = typeof b.code === 'string' ? b.code.trim() : '';
    const { rows } = await pool.query<{ admin_id: string; attempts: number; email: string }>(
      `SELECT c.admin_id, c.attempts, a.email FROM hse_dashboard.login_challenges c
         JOIN hse_dashboard.admins a ON a.id = c.admin_id
        WHERE c.token_hash = $1 AND c.expires_at > now()`,
      [sha256(ticket)],
    );
    const ch = rows[0];
    if (!ch) throw bad('This sign-in has expired. Enter your password again.');
    // Per admin and address (the ticket itself also dies after 5 wrong codes).
    const key = `2step:${req.ip}:${ch.admin_id}`;
    if (throttled(key)) throw tooMany();
    const used = await useSecondFactor(ch.admin_id, code);
    if (!used) {
      fail(key);
      const left = 4 - ch.attempts;
      if (left <= 0) await pool.query('DELETE FROM hse_dashboard.login_challenges WHERE token_hash = $1', [sha256(ticket)]);
      else await pool.query('UPDATE hse_dashboard.login_challenges SET attempts = attempts + 1 WHERE token_hash = $1', [sha256(ticket)]);
      req.admin = { id: ch.admin_id, email: ch.email };
      await logActivity(req, 'login_2step_failed');
      throw bad(left <= 0 ? 'Too many wrong codes. Enter your password again.' : 'Wrong code. Try the newest code in your app.');
    }
    fails.delete(key);
    await pool.query('DELETE FROM hse_dashboard.login_challenges WHERE token_hash = $1', [sha256(ticket)]);
    await pool.query('UPDATE hse_dashboard.admins SET last_login_at = now() WHERE id = $1', [ch.admin_id]);
    await startSession(req, reply, ch.admin_id);
    req.admin = { id: ch.admin_id, email: ch.email };
    await logActivity(req, used === 'recovery' ? 'login_recovery_code' : 'login');
    return { ok: true, usedRecoveryCode: used === 'recovery' };
  });

  // ---------------------------------------------------------------- the admin's own account
  app.get('/api/account', async (req) => {
    const a = requireAdmin(req);
    const { rows } = await pool.query(
      `SELECT email, created_at, last_login_at, totp_enabled_at, cardinality(recovery_codes) AS recovery_left
         FROM hse_dashboard.admins WHERE id = $1`,
      [a.id],
    );
    const sessions = await pool.query(
      `SELECT created_at, ip, user_agent, token_hash = $2 AS current FROM hse_dashboard.sessions
        WHERE admin_id = $1 AND expires_at > now() ORDER BY created_at DESC`,
      [a.id, sha256(req.cookies[COOKIE] ?? '')],
    );
    const r = rows[0];
    return {
      email: r.email,
      twoStep: !!r.totp_enabled_at,
      twoStepSince: r.totp_enabled_at,
      recoveryCodesLeft: r.recovery_left,
      sessions: sessions.rows,
    };
  });

  app.post('/api/account/password', async (req) => {
    const a = requireAdmin(req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    await checkPassword(req, a.id, b.current);
    const next = typeof b.password === 'string' ? b.password : '';
    if (next.length < 12) throw bad('New password must be at least 12 characters');
    if (next.length > 128) throw bad('Password is too long');
    await pool.query('UPDATE hse_dashboard.admins SET password_hash = $2 WHERE id = $1', [a.id, await hash(next, ARGON)]);
    await endOtherSessions(req, a.id);
    await logActivity(req, 'admin_password_changed');
    return { ok: true };
  });

  // Step 1: a new secret (shown as a QR code), kept aside until a first code proves the app has it.
  app.post('/api/account/2step/setup', async (req) => {
    const a = requireAdmin(req);
    const secret = newSecret();
    await pool.query('UPDATE hse_dashboard.admins SET totp_pending_enc = $2 WHERE id = $1', [a.id, seal(secret)]);
    const uri = otpauthUri(secret, a.email, `${config.projectName} dashboard`);
    const qr = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    return { secret, uri, qr };
  });

  app.post('/api/account/2step/enable', async (req) => {
    const a = requireAdmin(req);
    const code = String(((req.body ?? {}) as Record<string, unknown>).code ?? '').trim();
    const { rows } = await pool.query('SELECT totp_pending_enc FROM hse_dashboard.admins WHERE id = $1', [a.id]);
    if (!rows[0]?.totp_pending_enc) throw bad('Start the set-up first');
    const secret = open(rows[0].totp_pending_enc);
    const step = matchStep(secret, code, null);
    if (step === null) throw bad('That code is not right. Check the time on your phone and try the newest code.');
    const { codes, hashes } = newRecoveryCodes();
    await pool.query(
      `UPDATE hse_dashboard.admins SET totp_secret_enc = totp_pending_enc, totp_pending_enc = NULL,
         totp_enabled_at = now(), totp_last_step = $2, recovery_codes = $3 WHERE id = $1`,
      [a.id, step, hashes],
    );
    await endOtherSessions(req, a.id);
    await logActivity(req, 'admin_2step_enabled');
    return { ok: true, recoveryCodes: codes };
  });

  app.post('/api/account/2step/disable', async (req) => {
    const a = requireAdmin(req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    await checkPassword(req, a.id, b.password);
    if (!(await useSecondFactor(a.id, String(b.code ?? '').trim()))) throw bad('That code is not right');
    await pool.query(
      `UPDATE hse_dashboard.admins SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_enabled_at = NULL,
         totp_last_step = NULL, recovery_codes = '{}' WHERE id = $1`,
      [a.id],
    );
    await logActivity(req, 'admin_2step_disabled');
    return { ok: true };
  });

  app.post('/api/account/2step/recovery-codes', async (req) => {
    const a = requireAdmin(req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    if (!(await useSecondFactor(a.id, String(b.code ?? '').trim(), false))) throw bad('That code is not right');
    const { codes, hashes } = newRecoveryCodes();
    await pool.query('UPDATE hse_dashboard.admins SET recovery_codes = $2 WHERE id = $1', [a.id, hashes]);
    await logActivity(req, 'admin_recovery_codes_renewed');
    return { recoveryCodes: codes };
  });

  app.post('/api/account/sessions/end-others', async (req) => {
    const a = requireAdmin(req);
    await endOtherSessions(req, a.id);
    await logActivity(req, 'admin_sessions_ended');
    return { ok: true };
  });

  // Delete your own admin account (app stores ask for this). The last admin can't: someone must stay
  // to run the dashboard. Data in the projects is not touched: it belongs to the projects, not to you.
  app.post('/api/account/delete', async (req, reply) => {
    const me = requireAdmin(req);
    await checkPassword(req, me.id, ((req.body ?? {}) as Record<string, unknown>).password);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const { rows } = await c.query<{ id: string }>('SELECT id FROM hse_dashboard.admins ORDER BY id FOR UPDATE');
      if (!rows.some((r) => r.id === me.id)) throw unauthorized();
      if (rows.length < 2) throw bad('You are the only admin. Invite another admin first, or remove the whole install.');
      await c.query('DELETE FROM hse_dashboard.admin_links WHERE created_by = $1', [me.id]);
      await c.query('UPDATE hse_dashboard.ai_keys SET revoked_at = now() WHERE created_by = $1 AND revoked_at IS NULL', [me.id]);
      await c.query('DELETE FROM hse_dashboard.admins WHERE id = $1', [me.id]); // sessions and own links go with it
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    await logActivity(req, 'admin_deleted_own_account', me.email);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  // ---------------------------------------------------------------- Admins (Settings → Admins)
  // Other admins: invite with a one-time link (no email is sent: you pass the link on), make a link to set
  // a new password, turn off someone's 2-step (lost phone), remove. Changes ask for your own password.
  // scripts/reset-admin.sh stays as the last resort when nobody can sign in.
  const LINK_HOURS = 72;
  const newLink = async (req: FastifyRequest, kind: 'invite' | 'reset', email: string, adminId: string | null) => {
    const token = randomBytes(32).toString('base64url');
    // one open link per person: a new one replaces the old
    if (kind === 'invite') await pool.query(`DELETE FROM hse_dashboard.admin_links WHERE kind = 'invite' AND lower(email) = $1`, [email]);
    else await pool.query(`DELETE FROM hse_dashboard.admin_links WHERE kind = 'reset' AND admin_id = $1`, [adminId]);
    const { rows } = await pool.query<{ expires_at: string }>(
      `INSERT INTO hse_dashboard.admin_links (token_hash, kind, email, admin_id, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, now() + make_interval(hours => $6)) RETURNING expires_at`,
      [sha256(token), kind, email, adminId, req.admin!.id, LINK_HOURS],
    );
    return { token, expiresAt: rows[0]!.expires_at };
  };
  /** Another admin (not you: your own account is on the Account page). */
  const other = async (req: FastifyRequest): Promise<Admin> => {
    const me = requireAdmin(req);
    const id = String((req.params as { id?: string }).id ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw bad('Unknown admin');
    if (id === me.id) throw bad('For your own account, use the Account page');
    const { rows } = await pool.query<Admin>('SELECT id, email FROM hse_dashboard.admins WHERE id = $1', [id]);
    if (!rows[0]) throw bad('Unknown admin');
    return rows[0];
  };
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;

  app.get('/api/admins', async (req) => {
    const me = requireAdmin(req);
    await pool.query('DELETE FROM hse_dashboard.admin_links WHERE expires_at < now()');
    const admins = await pool.query(
      `SELECT id, email, created_at, last_login_at, totp_enabled_at IS NOT NULL AS two_step, id = $1 AS you
         FROM hse_dashboard.admins ORDER BY created_at`,
      [me.id],
    );
    const links = await pool.query(
      `SELECT l.id, l.kind, l.email, l.created_at, l.expires_at, a.email AS created_by
         FROM hse_dashboard.admin_links l LEFT JOIN hse_dashboard.admins a ON a.id = l.created_by
        ORDER BY l.created_at DESC`,
    );
    return { admins: admins.rows, links: links.rows, linkHours: LINK_HOURS };
  });

  app.post('/api/admins/invite', async (req) => {
    const me = requireAdmin(req);
    const b = body(req);
    await checkPassword(req, me.id, b.password);
    const email = validEmail(b.email);
    const { rows } = await pool.query('SELECT 1 FROM hse_dashboard.admins WHERE lower(email) = $1', [email]);
    if (rows.length) throw bad('This email is already an admin');
    const link = await newLink(req, 'invite', email, null);
    await logActivity(req, 'admin_invited', email);
    return link;
  });

  app.post('/api/admins/:id/reset-link', async (req) => {
    const me = requireAdmin(req);
    const a = await other(req);
    await checkPassword(req, me.id, body(req).password);
    const link = await newLink(req, 'reset', a.email, a.id);
    await logActivity(req, 'admin_reset_link', a.email);
    return link;
  });

  app.post('/api/admins/:id/2step-off', async (req) => {
    const me = requireAdmin(req);
    const a = await other(req);
    await checkPassword(req, me.id, body(req).password);
    await pool.query(
      `UPDATE hse_dashboard.admins SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_enabled_at = NULL,
         totp_last_step = NULL, recovery_codes = '{}' WHERE id = $1`,
      [a.id],
    );
    await pool.query('DELETE FROM hse_dashboard.sessions WHERE admin_id = $1', [a.id]);
    await logActivity(req, 'admin_2step_turned_off', a.email);
    return { ok: true };
  });

  app.post('/api/admins/:id/remove', async (req) => {
    const me = requireAdmin(req);
    const a = await other(req);
    await checkPassword(req, me.id, body(req).password);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      // one removal at a time: if the other admin has just removed you, nothing happens (someone always stays)
      const { rows } = await c.query<{ id: string }>('SELECT id FROM hse_dashboard.admins ORDER BY id FOR UPDATE');
      if (!rows.some((r) => r.id === me.id)) throw unauthorized();
      // whatever could let them back in goes first: links they made for others, and their AI assistants' keys
      await c.query('DELETE FROM hse_dashboard.admin_links WHERE created_by = $1', [a.id]);
      await c.query('UPDATE hse_dashboard.ai_keys SET revoked_at = now() WHERE created_by = $1 AND revoked_at IS NULL', [a.id]);
      await c.query('DELETE FROM hse_dashboard.admins WHERE id = $1', [a.id]); // their sessions and own links go with it
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    await logActivity(req, 'admin_removed', a.email);
    return { ok: true };
  });

  app.post('/api/admins/links/:id/cancel', async (req) => {
    requireAdmin(req);
    const id = String((req.params as { id?: string }).id ?? '');
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw bad('Unknown link');
    const { rows } = await pool.query<{ email: string }>('DELETE FROM hse_dashboard.admin_links WHERE id = $1 RETURNING email', [id]);
    if (rows[0]) await logActivity(req, 'admin_link_cancelled', rows[0].email);
    return { ok: true };
  });

  // ---- the link itself (not signed in): #join/<token> in the dashboard
  const openLink = async (token: unknown) => {
    const t = typeof token === 'string' ? token : '';
    if (t.length < 20 || t.length > 100) return null;
    const { rows } = await pool.query<{ id: string; kind: 'invite' | 'reset'; email: string; admin_id: string | null }>(
      'SELECT id, kind, email, admin_id FROM hse_dashboard.admin_links WHERE token_hash = $1 AND expires_at > now()',
      [sha256(t)],
    );
    return rows[0] ?? null;
  };
  const GONE = 'This link has expired or was already used. Ask an admin for a new one.';

  app.post('/api/join/check', async (req) => {
    if (throttled(`join:${req.ip}`)) throw tooMany();
    const l = await openLink(body(req).token);
    if (!l) {
      fail(`join:${req.ip}`);
      throw bad(GONE);
    }
    return { kind: l.kind, email: l.email };
  });

  app.post('/api/join', async (req, reply) => {
    if (throttled(`join:${req.ip}`)) throw tooMany();
    const b = body(req);
    const l = await openLink(b.token);
    if (!l) {
      fail(`join:${req.ip}`);
      throw bad(GONE);
    }
    const password = typeof b.password === 'string' ? b.password : '';
    if (password.length < 12) throw bad('Password must be at least 12 characters');
    if (password.length > 128) throw bad('Password is too long');
    // used up first, so the same link can't be used twice at the same moment
    const used = await pool.query('DELETE FROM hse_dashboard.admin_links WHERE id = $1 RETURNING id', [l.id]);
    if (!used.rows.length) throw bad(GONE);
    const pw = await hash(password, ARGON);
    if (l.kind === 'invite') {
      const { rows } = await pool.query<{ id: string }>(
        `INSERT INTO hse_dashboard.admins (email, password_hash) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id`,
        [l.email, pw],
      );
      if (!rows[0]) throw bad('This email is already an admin. Sign in instead.');
      await startSession(req, reply, rows[0].id);
      req.admin = { id: rows[0].id, email: l.email };
      await logActivity(req, 'admin_joined', l.email);
      return { ok: true, signedIn: true };
    }
    // reset: new password, every old sign-in ends
    const { rows } = await pool.query<{ two_step: boolean }>(
      'UPDATE hse_dashboard.admins SET password_hash = $2 WHERE id = $1 RETURNING totp_enabled_at IS NOT NULL AS two_step',
      [l.admin_id, pw],
    );
    if (!rows[0]) throw bad(GONE);
    await pool.query('DELETE FROM hse_dashboard.sessions WHERE admin_id = $1', [l.admin_id]);
    await pool.query('DELETE FROM hse_dashboard.login_challenges WHERE admin_id = $1', [l.admin_id]);
    req.admin = { id: l.admin_id!, email: l.email };
    await logActivity(req, 'admin_password_reset', l.email);
    // With 2-step on, the code is still needed: sign in as usual (password + code).
    if (rows[0].two_step) return { ok: true, signedIn: false };
    await startSession(req, reply, l.admin_id!);
    return { ok: true, signedIn: true };
  });

  app.post('/api/logout', async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) await pool.query('DELETE FROM hse_dashboard.sessions WHERE token_hash = $1', [sha256(token)]);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });
}
