// Shared helpers for the HSE - BEnd test suites.
// Tests run inside the "tests" container (see tests/run.sh) on the stack's own networks.
// Everything they create uses the "hse-test" prefix and is removed at the end.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';

export const env = {
  url: process.env.GATEWAY_URL ?? 'http://gateway:8080',
  dashboard: process.env.DASHBOARD_URL ?? 'http://dashboard:3000',
  anon: process.env.ANON_KEY,
  service: process.env.SERVICE_ROLE_KEY,
  jwtSecret: process.env.JWT_SECRET,
  internalEmailKey: process.env.INTERNAL_EMAIL_KEY, // messaging → auth, emails only
};

export const TEST_DOMAIN = 'hse-test.invalid'; // never delivered (".invalid" is reserved)
export const PREFIX = 'hse-test';
export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3 });
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The gateway allows 5 auth requests/second per address: space calls out a little.
export const paced = async (...a) => {
  await sleep(220);
  return fetch(...a);
};
export const client = () =>
  createClient(env.url, env.anon, { auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: paced } });
// A real, revocable session for a test user WITHOUT the password sign-in (which is rate limited
// per address: 30 per 15 min). Same claims as HSE Auth issues; signed with the project's secret.
export async function userToken(user) {
  const { rows } = await db.query(`INSERT INTO auth.sessions (user_id) VALUES ($1) RETURNING id`, [user.id]);
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub: user.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: user.email,
    session_id: rows[0].id,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
    aal: 'aal1',
    amr: [{ method: 'password', timestamp: now }],
    is_anonymous: false,
    iat: now,
    exp: now + 3600,
  })}`;
  return `${body}.${createHmac('sha256', env.jwtSecret).update(body).digest('base64url')}`;
}
// A client that acts as that user (REST, storage, functions, realtime).
export const userClient = (token) =>
  createClient(env.url, env.anon, {
    accessToken: async () => token,
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: paced },
  });

export const admin = () => createClient(env.url, env.service, { auth: { persistSession: false }, global: { fetch: paced } });

export const uniq = () => `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
export const testEmail = (tag = 'u') => `${PREFIX}-${tag}-${uniq()}@${TEST_DOMAIN}`;

// ---------------------------------------------------------------- results
const results = [];
let suite = '';
export function section(name) {
  suite = name;
  console.log(`\n${name}`);
}
export function ok(cond, msg) {
  results.push({ suite, ok: !!cond, msg });
  console.log(`  ${cond ? '✓' : '✗'} ${msg}`);
}
export const summary = () => ({ passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok) });

export async function waitFor(fn, ms = 6000) {
  const end = Date.now() + ms;
  let r;
  while (Date.now() < end) {
    try {
      r = await fn();
      if (r) return r;
    } catch {
      /* retry */
    }
    await sleep(300);
  }
  return r;
}

// ---------------------------------------------------------------- users
/** A confirmed user made with the admin API (doesn't count against the sign-up limit). */
export async function makeUser(tag = 'u', password = 'Test-password-1') {
  const email = testEmail(tag);
  const r = await fetch(`${env.url}/auth/v1/admin/users`, {
    method: 'POST',
    headers: { apikey: env.service, authorization: `Bearer ${env.service}`, 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  const user = await r.json();
  if (!r.ok) throw new Error(`could not create test user: ${JSON.stringify(user)}`);
  return { email, password, id: user.id };
}

// Emails aren't readable from here, so after the stack has issued a code the test replaces
// it (in the database) with a known one — the same hashing HSE Auth uses.
export const KNOWN_CODE = '424242';
const hmac = (s) => createHmac('sha256', env.jwtSecret).update(s).digest('hex');

export async function knownEmailCode(userId, type) {
  const { rowCount } = await db.query(
    `UPDATE auth.one_time_tokens SET code_hash = $3
     WHERE id = (SELECT id FROM auth.one_time_tokens WHERE user_id = $1 AND token_type = $2 AND used_at IS NULL
                 ORDER BY created_at DESC LIMIT 1)`,
    [userId, type, hmac(`${userId}:${type}:${KNOWN_CODE}`)],
  );
  return rowCount ? KNOWN_CODE : null;
}

export async function knownMfaCode(factorId, challengeId) {
  await db.query('UPDATE auth.mfa_challenges SET code_hash = $2 WHERE id = $1', [challengeId, hmac(`mfa:${factorId}:${challengeId}:${KNOWN_CODE}`)]);
  return KNOWN_CODE;
}

export const claims = (jwt) => JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString());

// ---------------------------------------------------------------- dashboard
// A temporary admin + session for the tests, removed at the end. The dashboard only answers
// to "localhost", so requests carry that Host header.
let dashToken = null;
export async function dashboardSession() {
  if (dashToken) return dashToken;
  dashToken = randomBytes(32).toString('base64url');
  const { rows } = await db.query(
    `INSERT INTO hse_dashboard.admins (email, password_hash) VALUES ($1, 'test-session-only') RETURNING id`,
    [`${PREFIX}-admin-${uniq()}@${TEST_DOMAIN}`],
  );
  await db.query(
    `INSERT INTO hse_dashboard.sessions (token_hash, admin_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')`,
    [createHash('sha256').update(dashToken).digest('hex'), rows[0].id],
  );
  return dashToken;
}

// opts.cookie: use this session token instead of the test admin's (null = no cookie at all).
// opts.headers: extra headers (e.g. x-hse-project: work in another project environment).
export async function dash(method, path, body, opts = {}) {
  const token = opts.cookie !== undefined ? opts.cookie : await dashboardSession();
  const u = new URL(path, env.dashboard);
  // opts.raw: send these bytes as they are (opts.contentType), e.g. an upload
  const data = opts.raw ?? (body === undefined ? null : Buffer.from(JSON.stringify(body)));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method,
        headers: {
          host: 'localhost',
          ...(token ? { cookie: `hse_session=${token}` } : {}),
          'x-hse-request': '1',
          ...(opts.headers ?? {}),
          ...(data ? { 'content-type': opts.contentType ?? 'application/json', 'content-length': data.length } : {}),
        },
        timeout: 330_000,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode, json, text, headers: res.headers, buf: Buffer.concat(chunks) });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// ---------------------------------------------------------------- cleanup
export async function cleanup() {
  const like = `${PREFIX}%`;
  const q = (sql, p = []) => db.query(sql, p).catch((e) => console.log(`  (cleanup) ${e.message}`));
  // jobs and webhooks (webhooks through the dashboard so their triggers are dropped)
  const hooks = await db.query('SELECT id FROM hse_scheduler.webhooks WHERE name LIKE $1', [like]).catch(() => ({ rows: [] }));
  for (const h of hooks.rows) await dash('DELETE', `/api/webhooks/${h.id}`).catch(() => {});
  await q('DELETE FROM hse_scheduler.jobs WHERE name LIKE $1', [like]);
  // functions (through the dashboard so the deployed copies are removed too)
  const fns = await db.query('SELECT name FROM hse_dashboard.functions WHERE name LIKE $1', [like]).catch(() => ({ rows: [] }));
  for (const f of fns.rows) await dash('DELETE', `/api/functions/${f.name}`).catch(() => {});
  // files and buckets
  const buckets = await db.query('SELECT id FROM storage.buckets WHERE id LIKE $1', [like]).catch(() => ({ rows: [] }));
  for (const b of buckets.rows) {
    const st = admin().storage;
    for (;;) {
      const { data } = await db.query('SELECT name FROM storage.objects WHERE bucket_id = $1 LIMIT 100', [b.id]).then((r) => ({ data: r.rows }));
      if (!data.length) break;
      await st.from(b.id).remove(data.map((o) => o.name));
    }
    await st.deleteBucket(b.id);
  }
  // realtime: rules made by the tests on realtime.messages
  await q(`DO $$ DECLARE r record; BEGIN
    FOR r IN SELECT policyname FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'messages' AND policyname LIKE 'hse_test%' LOOP
      EXECUTE format('DROP POLICY %I ON realtime.messages', r.policyname);
    END LOOP;
    FOR r IN SELECT policyname FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname LIKE 'hse-test%' LOOP
      EXECUTE format('DROP POLICY %I ON storage.objects', r.policyname);
    END LOOP; END $$`);
  // tables / views made by the tests
  await q(`DO $$ DECLARE r record; BEGIN
    FOR r IN SELECT c.relname, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relname LIKE 'hse_test%' AND c.relkind IN ('v','m') LOOP
      EXECUTE format(CASE r.relkind WHEN 'v' THEN 'DROP VIEW IF EXISTS public.%I CASCADE' ELSE 'DROP MATERIALIZED VIEW IF EXISTS public.%I CASCADE' END, r.relname);
    END LOOP;
    FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'public' AND c.relname LIKE 'hse_test%' AND c.relkind = 'r' LOOP
      EXECUTE format('DROP TABLE IF EXISTS public.%I CASCADE', r.relname);
    END LOOP; END $$`);
  // users and the temporary dashboard admin
  await q('DELETE FROM auth.users WHERE email LIKE $1', [`%@${TEST_DOMAIN}`]);
  await q('DELETE FROM hse_dashboard.admins WHERE email LIKE $1', [`%@${TEST_DOMAIN}`]);
  await q(`DELETE FROM hse_dashboard.ai_keys WHERE name LIKE 'hse-test %'`);
  // database functions the tests made (Database page)
  await q(`DO $$ DECLARE r record; BEGIN
    FOR r IN SELECT p.oid::regprocedure AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = 'public' AND p.proname LIKE 'hse\\_test\\_%' LOOP
      EXECUTE format('DROP FUNCTION IF EXISTS %s CASCADE', r.f);
    END LOOP; END $$`);
  // enums the tests made (Database page), after the tables that used them
  await q(`DO $$ DECLARE r record; BEGIN
    FOR r IN SELECT t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
             WHERE n.nspname = 'public' AND t.typtype = 'e' AND t.typname LIKE 'hse_test%' LOOP
      EXECUTE format('DROP TYPE IF EXISTS public.%I CASCADE', r.typname);
    END LOOP; END $$`);
  // structure changes the tests made (recorded for Changes, docs/TECHNICAL.md)
  await q(`DELETE FROM hse_platform.schema_changes WHERE array_to_string(statements, ' ') ~ '(hse_test|hse-test)'`);
}

// RFC 6238 code for now, like an authenticator app.
export function totpCode(secret, now = Date.now()) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, value = 0;
  const out = [];
  for (const ch of secret) {
    value = (value << 5) | A.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(now / 30000)));
  const h = createHmac('sha1', Buffer.from(out)).update(msg).digest();
  const off = h[h.length - 1] & 15;
  return String((h.readUInt32BE(off) & 0x7fffffff) % 1000000).padStart(6, '0');
}
