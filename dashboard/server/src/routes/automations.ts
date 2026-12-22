// Scheduled jobs and outgoing database webhooks (run by the scheduler service).
import { randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { CronExpressionParser } from 'cron-parser';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { logActivity } from '../admin-auth.js';
import { ident, pool } from '../db.js';
import { bad, notFound } from '../errors.js';
import { FN_NAME_RE } from '../functions-store.js';

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const HEADER_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const TIMEZONES = new Set(['UTC', ...Intl.supportedValuesOf('timeZone')]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const idOf = (req: FastifyRequest) => {
  const id = (req.params as { id?: string }).id ?? '';
  if (!UUID_RE.test(id)) throw notFound();
  return id;
};

/** Next run times, or an error message. Only standard 5-field cron (at most once a minute). */
export function preview(schedule: string, timezone: string, count = 5): { runs: string[] } | { error: string } {
  if (!TIMEZONES.has(timezone)) return { error: 'Unknown time zone' };
  const s = schedule.trim().replace(/\s+/g, ' ');
  if (s.split(' ').length !== 5) return { error: 'Use 5 fields: minute hour day month weekday (e.g. "0 3 * * *")' };
  try {
    const e = CronExpressionParser.parse(s, { tz: timezone });
    return { runs: Array.from({ length: count }, () => e.next().toDate().toISOString()) };
  } catch (err) {
    return { error: `Invalid schedule: ${(err as Error).message}` };
  }
}

export function checkUrl(raw: unknown): string {
  const s = String(raw ?? '').trim();
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw bad('Enter a full URL, e.g. https://example.com/hook');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw bad('Only http(s) URLs are allowed');
  if (u.username || u.password) throw bad('Put credentials in a header, not in the URL');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) || host === 'localhost' || !host.includes('.')) {
    throw bad('Use a public address. Internal addresses are blocked (to reach your own code, choose a function).');
  }
  if (s.length > 2000) throw bad('URL is too long');
  return s;
}

export function checkHeaders(raw: unknown): Record<string, string> {
  const h = obj(raw);
  const out: Record<string, string> = {};
  const entries = Object.entries(h);
  if (entries.length > 20) throw bad('At most 20 headers');
  for (const [k, v] of entries) {
    if (!HEADER_RE.test(k)) throw bad(`Invalid header name: ${k}`);
    if (/^(host|content-length|transfer-encoding|connection|x-hse-.*)$/i.test(k)) throw bad(`Header ${k} is set automatically`);
    const val = String(v ?? '');
    if (/[\r\n]/.test(val) || val.length > 4000) throw bad(`Invalid value for header ${k}`);
    out[k] = val;
  }
  return out;
}

async function tableExists(name: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = $1 AND c.relkind IN ('r', 'p')`,
    [name],
  );
  return rows.length > 0;
}

const triggerName = (id: string) => `hse_wh_${id.replace(/-/g, '')}`;

export async function automationRoutes(app: FastifyInstance): Promise<void> {
  // ================================================================ jobs
  function jobInput(body: unknown) {
    const b = obj(body);
    const name = String(b.name ?? '').trim();
    if (!NAME_RE.test(name)) throw bad('Name: lowercase letters, digits, - and _');
    const schedule = String(b.schedule ?? '').trim().replace(/\s+/g, ' ');
    const timezone = String(b.timezone ?? 'UTC');
    const p = preview(schedule, timezone, 1);
    if ('error' in p) throw bad(p.error);
    const action = String(b.action ?? '');
    if (!['sql', 'function', 'url'].includes(action)) throw bad('Choose what the job does');
    const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(String(b.method)) ? String(b.method) : 'POST';
    const timeout = Number(b.timeout_s ?? 30);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300) throw bad('Time limit: 1–300 seconds');
    const body2 = b.body === undefined || b.body === null || b.body === '' ? null : String(b.body);
    if (body2 && body2.length > 65_536) throw bad('Body is too large (max 64 KB)');
    const sql = action === 'sql' ? String(b.sql ?? '').trim() : null;
    if (action === 'sql' && !sql) throw bad('Write the SQL to run');
    if (sql && sql.length > 65_536) throw bad('SQL is too large');
    const fn = action === 'function' ? String(b.function_name ?? '') : null;
    if (action === 'function' && !FN_NAME_RE.test(fn ?? '')) throw bad('Choose a function');
    const url = action === 'url' ? checkUrl(b.url) : null;
    const headers = action === 'sql' ? {} : checkHeaders(b.headers);
    return { name, schedule, timezone, action, sql, fn, url, method, headers, body: action === 'sql' ? null : body2, timeout, enabled: b.enabled !== false };
  }

  app.get('/api/jobs', async () => {
    const { rows } = await pool.query(
      `SELECT id, name, schedule, timezone, action, enabled, next_run_at, last_run_at, last_status FROM hse_scheduler.jobs ORDER BY name`,
    );
    const hb = await pool.query<{ age: number }>('SELECT extract(epoch FROM now() - beat_at)::int AS age FROM hse_scheduler.heartbeat WHERE id = 1');
    return { jobs: rows, schedulerOk: (hb.rows[0]?.age ?? 999) < 40, timezones: [...TIMEZONES] };
  });

  app.post('/api/jobs/preview', async (req) => {
    const b = obj(req.body);
    return preview(String(b.schedule ?? ''), String(b.timezone ?? 'UTC'));
  });

  app.get('/api/jobs/:id', async (req) => {
    const id = idOf(req);
    const { rows } = await pool.query('SELECT * FROM hse_scheduler.jobs WHERE id = $1', [id]);
    if (!rows[0]) throw notFound('Job not found');
    const runs = await pool.query(
      'SELECT id, trigger, status, message, started_at, finished_at, duration_ms FROM hse_scheduler.job_runs WHERE job_id = $1 ORDER BY started_at DESC LIMIT 100',
      [id],
    );
    return { job: rows[0], runs: runs.rows };
  });

  app.post('/api/jobs', async (req) => {
    const j = jobInput(req.body);
    try {
      const { rows } = await pool.query(
        `INSERT INTO hse_scheduler.jobs (name, schedule, timezone, action, sql, function_name, url, method, headers, body, timeout_s, enabled)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
        [j.name, j.schedule, j.timezone, j.action, j.sql, j.fn, j.url, j.method, JSON.stringify(j.headers), j.body, j.timeout, j.enabled],
      );
      await logActivity(req, 'job_created', j.name);
      return { id: rows[0].id };
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw bad('A job with this name already exists');
      throw e;
    }
  });

  app.put('/api/jobs/:id', async (req) => {
    const id = idOf(req);
    const j = jobInput(req.body);
    try {
      const r = await pool.query(
        `UPDATE hse_scheduler.jobs SET name=$2, schedule=$3, timezone=$4, action=$5, sql=$6, function_name=$7, url=$8, method=$9,
           headers=$10, body=$11, timeout_s=$12, enabled=$13, next_run_at=NULL, updated_at=now() WHERE id=$1`,
        [id, j.name, j.schedule, j.timezone, j.action, j.sql, j.fn, j.url, j.method, JSON.stringify(j.headers), j.body, j.timeout, j.enabled],
      );
      if (!r.rowCount) throw notFound('Job not found');
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw bad('A job with this name already exists');
      throw e;
    }
    await logActivity(req, 'job_updated', j.name);
    return { ok: true };
  });

  app.post('/api/jobs/:id/run', async (req) => {
    const id = idOf(req);
    const r = await pool.query('UPDATE hse_scheduler.jobs SET run_requested_at = now() WHERE id = $1 RETURNING name', [id]);
    if (!r.rowCount) throw notFound('Job not found');
    await logActivity(req, 'job_run_now', r.rows[0].name);
    return { ok: true };
  });

  app.delete('/api/jobs/:id', async (req) => {
    const id = idOf(req);
    const r = await pool.query('DELETE FROM hse_scheduler.jobs WHERE id = $1 RETURNING name', [id]);
    if (!r.rowCount) throw notFound('Job not found');
    await logActivity(req, 'job_deleted', r.rows[0].name);
    return { ok: true };
  });

  // ================================================================ webhooks
  async function hookInput(body: unknown) {
    const b = obj(body);
    const name = String(b.name ?? '').trim();
    if (!NAME_RE.test(name)) throw bad('Name: lowercase letters, digits, - and _');
    const table = String(b.table_name ?? '');
    if (!(await tableExists(table))) throw bad('Choose a table');
    const events = Array.isArray(b.events) ? [...new Set(b.events.map(String))] : [];
    if (!events.length || events.some((e) => !['INSERT', 'UPDATE', 'DELETE'].includes(e))) throw bad('Choose at least one event');
    const target = String(b.target ?? '');
    if (!['function', 'url'].includes(target)) throw bad('Choose where to send it');
    const fn = target === 'function' ? String(b.function_name ?? '') : null;
    if (target === 'function' && !FN_NAME_RE.test(fn ?? '')) throw bad('Choose a function');
    const url = target === 'url' ? checkUrl(b.url) : null;
    const method = ['POST', 'PUT', 'PATCH'].includes(String(b.method)) ? String(b.method) : 'POST';
    const timeout = Number(b.timeout_s ?? 10);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 30) throw bad('Time limit: 1–30 seconds');
    return { name, table, events, target, fn, url, method, headers: checkHeaders(b.headers), timeout, enabled: b.enabled !== false };
  }

  async function setTrigger(c: { query: typeof pool.query }, id: string, table: string, events: string[]) {
    await dropTrigger(c, id);
    await c.query(
      `CREATE TRIGGER ${ident(triggerName(id))} AFTER ${events.join(' OR ')} ON public.${ident(table)}
       FOR EACH ROW EXECUTE FUNCTION hse_scheduler.enqueue_webhook('${id}')`,
    );
  }
  async function dropTrigger(c: { query: typeof pool.query }, id: string) {
    const { rows } = await c.query<{ tbl: string }>(
      `SELECT c.relname AS tbl FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE t.tgname = $1`,
      [triggerName(id)],
    );
    for (const r of rows) await c.query(`DROP TRIGGER IF EXISTS ${ident(triggerName(id))} ON public.${ident(r.tbl)}`);
  }

  async function inTx<T>(fn: (c: { query: typeof pool.query }) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const r = await fn(c as unknown as { query: typeof pool.query });
      await c.query('COMMIT');
      return r;
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      if ((e as { code?: string }).code === '23505') throw bad('A webhook with this name already exists');
      throw e;
    } finally {
      c.release();
    }
  }

  app.get('/api/webhooks', async () => {
    const { rows } = await pool.query(
      `SELECT w.id, w.name, w.table_name, w.events, w.target, w.function_name, w.url, w.enabled,
         (SELECT count(*)::int FROM hse_scheduler.webhook_events e WHERE e.webhook_id = w.id AND e.status = 'failed') AS failed,
         (SELECT count(*)::int FROM hse_scheduler.webhook_events e WHERE e.webhook_id = w.id AND e.status IN ('pending','delivering')) AS pending
       FROM hse_scheduler.webhooks w ORDER BY w.name`,
    );
    const tables = await pool.query<{ name: string }>(
      `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r','p') ORDER BY 1`,
    );
    const fns = await pool.query<{ name: string }>('SELECT name FROM hse_dashboard.functions ORDER BY name').catch(() => ({ rows: [] }));
    const hb = await pool.query<{ age: number }>('SELECT extract(epoch FROM now() - beat_at)::int AS age FROM hse_scheduler.heartbeat WHERE id = 1');
    return { webhooks: rows, tables: tables.rows.map((t) => t.name), functions: fns.rows.map((f) => f.name), schedulerOk: (hb.rows[0]?.age ?? 999) < 40 };
  });

  app.get('/api/webhooks/:id', async (req) => {
    const id = idOf(req);
    const { rows } = await pool.query(
      `SELECT id, name, table_name, events, target, function_name, url, method, headers, timeout_s, enabled, created_at, updated_at,
              '••••' || right(secret, 4) AS secret_hint
       FROM hse_scheduler.webhooks WHERE id = $1`,
      [id],
    );
    if (!rows[0]) throw notFound('Webhook not found');
    const events = await pool.query(
      `SELECT id, payload->>'type' AS type, status, attempts, last_status_code, last_error, created_at, next_attempt_at, delivered_at,
              left(payload::text, 2000) AS payload
       FROM hse_scheduler.webhook_events WHERE webhook_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [id],
    );
    return { webhook: rows[0], events: events.rows };
  });

  app.post('/api/webhooks', async (req) => {
    const h = await hookInput(req.body);
    const secret = randomBytes(32).toString('hex');
    const id = await inTx(async (c) => {
      const { rows } = await c.query<{ id: string }>(
        `INSERT INTO hse_scheduler.webhooks (name, table_name, events, target, function_name, url, method, headers, timeout_s, enabled, secret)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
        [h.name, h.table, h.events, h.target, h.fn, h.url, h.method, JSON.stringify(h.headers), h.timeout, h.enabled, secret],
      );
      await setTrigger(c, rows[0]!.id, h.table, h.events);
      return rows[0]!.id;
    });
    await logActivity(req, 'webhook_created', `${h.name} (${h.table})`);
    return { id, secret }; // shown once; can be revealed again (logged)
  });

  app.put('/api/webhooks/:id', async (req) => {
    const id = idOf(req);
    const h = await hookInput(req.body);
    await inTx(async (c) => {
      const r = await c.query(
        `UPDATE hse_scheduler.webhooks SET name=$2, table_name=$3, events=$4, target=$5, function_name=$6, url=$7, method=$8,
           headers=$9, timeout_s=$10, enabled=$11, updated_at=now() WHERE id=$1`,
        [id, h.name, h.table, h.events, h.target, h.fn, h.url, h.method, JSON.stringify(h.headers), h.timeout, h.enabled],
      );
      if (!r.rowCount) throw notFound('Webhook not found');
      await setTrigger(c, id, h.table, h.events);
    });
    await logActivity(req, 'webhook_updated', h.name);
    return { ok: true };
  });

  app.post('/api/webhooks/:id/secret', async (req) => {
    const id = idOf(req);
    const rotate = obj(req.body).rotate === true;
    const q = rotate
      ? await pool.query('UPDATE hse_scheduler.webhooks SET secret = $2, updated_at = now() WHERE id = $1 RETURNING name, secret', [id, randomBytes(32).toString('hex')])
      : await pool.query('SELECT name, secret FROM hse_scheduler.webhooks WHERE id = $1', [id]);
    if (!q.rows[0]) throw notFound('Webhook not found');
    await logActivity(req, rotate ? 'webhook_secret_rotated' : 'webhook_secret_revealed', q.rows[0].name);
    return { secret: q.rows[0].secret };
  });

  // Sends a sample event (type "TEST") through the normal delivery path.
  app.post('/api/webhooks/:id/test', async (req) => {
    const id = idOf(req);
    const { rows } = await pool.query('SELECT name, table_name FROM hse_scheduler.webhooks WHERE id = $1', [id]);
    if (!rows[0]) throw notFound('Webhook not found');
    await pool.query(
      `INSERT INTO hse_scheduler.webhook_events (webhook_id, payload) VALUES ($1, $2)`,
      [id, JSON.stringify({ type: 'TEST', table: rows[0].table_name, schema: 'public', record: { hello: 'from HSE - BEnd' }, old_record: null })],
    );
    await pool.query(`SELECT pg_notify('hse_webhooks', '')`);
    await logActivity(req, 'webhook_tested', rows[0].name);
    return { ok: true };
  });

  app.post('/api/webhooks/:id/events/:eid/retry', async (req) => {
    const id = idOf(req);
    const eid = Number((req.params as { eid: string }).eid);
    const r = await pool.query(
      `UPDATE hse_scheduler.webhook_events SET status = 'pending', next_attempt_at = now(), updated_at = now()
       WHERE id = $2 AND webhook_id = $1 AND status = 'failed'`,
      [id, eid],
    );
    if (!r.rowCount) throw bad('Only failed deliveries can be retried');
    await pool.query(`SELECT pg_notify('hse_webhooks', '')`);
    return { ok: true };
  });

  app.delete('/api/webhooks/:id', async (req) => {
    const id = idOf(req);
    const name = await inTx(async (c) => {
      await dropTrigger(c, id);
      const r = await c.query<{ name: string }>('DELETE FROM hse_scheduler.webhooks WHERE id = $1 RETURNING name', [id]);
      if (!r.rowCount) throw notFound('Webhook not found');
      return r.rows[0]!.name;
    });
    await logActivity(req, 'webhook_deleted', name);
    return { ok: true };
  });
}
