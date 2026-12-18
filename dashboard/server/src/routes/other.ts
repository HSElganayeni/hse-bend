// Overview, SQL editor, auth users (via HSE Auth admin API), settings.
import type { FastifyInstance, FastifyReply } from 'fastify';
import { config } from '../config.js';
import { controlPool, envHeader, pool } from '../db.js';
import { ApiError, bad } from '../errors.js';
import { logActivity } from '../admin-auth.js';
import { serviceStatus } from '../health.js';
import { updates } from '../updates.js';

/** Calls the HSE Auth admin API with the service_role key (never exposed to the browser). */
/** `done` (the activity log line) runs only when auth did it. */
async function authAdmin(reply: FastifyReply, path: string, init: { method?: string; body?: unknown; done?: () => Promise<unknown> } = {}) {
  const r = await fetch(`${config.authUrl}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      apikey: config.serviceRoleKey,
      authorization: `Bearer ${config.serviceRoleKey}`,
      'content-type': 'application/json',
      ...envHeader(),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw new ApiError(503, 'Auth service is not reachable');
  });
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new ApiError(r.status, String(data.msg ?? 'Auth service error'));
  await init.done?.();
  return reply.send(data);
}

const UUID_RE = /^[0-9a-f-]{36}$/i;

export async function otherRoutes(app: FastifyInstance): Promise<void> {
  // ---------------------------------------------------------------- overview
  app.get('/api/overview', async () => {
    const health = await serviceStatus();
    const stats = await pool
      .query(
        `SELECT
           (SELECT count(*) FROM auth.users)::int AS users,
           (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relkind IN ('r','p'))::int AS tables,
           pg_database_size(current_database())::float8 AS db_size,
           (SELECT count(*) FROM storage.objects)::int AS files,
           (SELECT COALESCE(sum((metadata->>'size')::bigint), 0)::float8 FROM storage.objects) AS files_size,
           (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::int AS connections,
           split_part(version(), ' ', 2) AS pg_version`,
      )
      .then((r) => r.rows[0])
      .catch(() => null);
    return {
      services: health.services,
      stats: { ...stats, realtime_connections: health.realtimeConnections },
    };
  });

  // ---------------------------------------------------------------- status bar (bottom of every page)
  app.get('/api/status', async () => {
    const [health, db, alerts] = await Promise.all([
      serviceStatus(),
      pool
        .query<{ pg: string; size: number; connections: number }>(
          `SELECT split_part(version(), ' ', 2) AS pg, pg_database_size(current_database())::float8 AS size,
                  (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database())::int AS connections`,
        )
        .then((r) => r.rows[0] ?? null)
        .catch(() => null),
      controlPool // alerts belong to the whole server
        .query<{ enabled: boolean; problems: number }>(
          `SELECT (SELECT enabled FROM hse_dashboard.alert_settings WHERE id = 1) AS enabled,
                  (SELECT count(*) FROM hse_dashboard.alert_state)::int AS problems`,
        )
        .then((r) => r.rows[0] ?? null)
        .catch(() => null),
    ]);
    const up = Object.values(health.services).filter(Boolean).length;
    return {
      product: { name: config.productName, version: config.productVersion },
      project: config.projectName,
      env: config.env,
      postgres: db?.pg ?? null,
      dbSize: db?.size ?? null, // bytes
      connections: db?.connections ?? null,
      realtimeConnections: health.realtimeConnections,
      services: {
        up,
        total: Object.keys(health.services).length,
        down: Object.entries(health.services).filter(([, v]) => !v).map(([k]) => k),
      },
      alerts: { enabled: alerts?.enabled ?? false, problems: alerts?.problems ?? 0 },
    };
  });

  // ---------------------------------------------------------------- newer version? (About page, status bar)
  app.get('/api/updates', async () => updates());

  // ---------------------------------------------------------------- SQL editor
  app.post('/api/sql', async (req) => {
    const query = ((req.body ?? {}) as { query?: string }).query ?? '';
    if (!query.trim()) throw bad('Write a query first');
    if (query.length > 100_000) throw bad('Query is too long');
    const c = await pool.connect();
    const started = Date.now();
    try {
      const res = await c.query(query);
      const list = Array.isArray(res) ? res : [res];
      await logActivity(req, 'sql', query.slice(0, 300));
      return {
        ms: Date.now() - started,
        results: list.map((r) => ({
          command: r.command,
          rowCount: r.rowCount,
          fields: (r.fields ?? []).map((f: { name: string }) => f.name),
          rows: (r.rows ?? []).slice(0, 1000),
          truncated: (r.rows ?? []).length > 1000,
        })),
      };
    } finally {
      c.release();
    }
  });

  // ---------------------------------------------------------------- auth users
  app.get('/api/users', async (req, reply) => {
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const page = Number.parseInt(q.page ?? '1', 10) || 1;
    return authAdmin(reply, `/admin/users?page=${page}&per_page=50`);
  });

  app.post('/api/users', async (req, reply) => {
    return authAdmin(reply, '/admin/users', { method: 'POST', body: req.body ?? {}, done: () => logActivity(req, 'user_created', String((req.body as { email?: string })?.email ?? '')) });
  });

  app.put('/api/users/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!UUID_RE.test(id)) throw bad('Invalid user id');
    return authAdmin(reply, `/admin/users/${id}`, { method: 'PUT', body: req.body ?? {}, done: () => logActivity(req, 'user_updated', id) });
  });

  app.delete('/api/users/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!UUID_RE.test(id)) throw bad('Invalid user id');
    return authAdmin(reply, `/admin/users/${id}`, { method: 'DELETE', done: () => logActivity(req, 'user_deleted', id) });
  });

  app.delete('/api/users/:id/factors', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!UUID_RE.test(id)) throw bad('Invalid user id');
    return authAdmin(reply, `/admin/users/${id}/factors`, { method: 'DELETE', done: () => logActivity(req, 'user_mfa_reset', id) });
  });

  app.get('/api/audit', async (_req, reply) => authAdmin(reply, '/admin/audit?limit=200'));

  // ---------------------------------------------------------------- auth settings (sign-in methods, emails)
  const SECTIONS = new Set(['general', 'smtp', 'google', 'apple', 'templates', 'captcha']);
  app.get('/api/auth-settings', async (_req, reply) => authAdmin(reply, '/admin/settings'));
  app.put('/api/auth-settings/:section', async (req, reply) => {
    const section = (req.params as { section: string }).section;
    if (!SECTIONS.has(section)) throw bad('Unknown section');
    return authAdmin(reply, `/admin/settings/${section}`, { method: 'PUT', body: req.body ?? {}, done: () => logActivity(req, 'auth_settings_updated', section) });
  });
  app.post('/api/auth-settings/test-email', async (req, reply) => {
    return authAdmin(reply, '/admin/settings/test-email', { method: 'POST', body: req.body ?? {}, done: () => logActivity(req, 'test_email_sent', String((req.body as { to?: string })?.to ?? '')) });
  });

  // ---------------------------------------------------------------- token signing keys (ES256, auth/src/signing.ts)
  app.get('/api/signing-keys', async (_req, reply) => authAdmin(reply, '/admin/signing-keys'));
  app.post('/api/signing-keys/rotate', async (req, reply) => {
    return authAdmin(reply, '/admin/signing-keys/rotate', { method: 'POST', body: {}, done: () => logActivity(req, 'signing_key_rotated') });
  });

  app.get('/api/activity', async () => {
    const { rows } = await controlPool.query(
      `SELECT a.created_at, a.action, a.target, host(a.ip) AS ip, ad.email AS admin
       FROM hse_dashboard.activity a LEFT JOIN hse_dashboard.admins ad ON ad.id = a.admin_id
       ORDER BY a.id DESC LIMIT 200`,
    );
    return { events: rows };
  });

  // ---------------------------------------------------------------- migrations
  app.get('/api/migrations', async () => {
    const q = (sql: string) => pool.query(sql).then((r) => r.rows).catch(() => []);
    const [platform, project] = await Promise.all([
      q('SELECT version, applied_at FROM hse_platform.migrations ORDER BY version'),
      q('SELECT version, checksum, applied_at FROM hse_platform.project_migrations ORDER BY version'),
    ]);
    return { platform, project };
  });

  // ---------------------------------------------------------------- settings
  app.get('/api/settings', async () => ({
    apiUrl: config.apiExternalUrl,
    restUrl: `${config.apiExternalUrl}/rest/v1`,
    authUrl: `${config.apiExternalUrl}/auth/v1`,
    anonKey: config.anonKey,
    serviceKeyPreview: `${config.serviceRoleKey.slice(0, 12)}…${config.serviceRoleKey.slice(-6)}`,
    environment: config.env,
  }));

  app.post('/api/settings/reveal-service-key', async (req) => {
    await logActivity(req, 'service_key_revealed');
    return { serviceKey: config.serviceRoleKey };
  });
}
