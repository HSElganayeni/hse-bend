// AI access: an MCP server (Model Context Protocol) at /mcp, so AI tools that support MCP can
// work on this project. Each assistant has its own key (AI access keys, API & Settings):
//   read-only keys: look at tables, rules, functions, logs, and run SELECT queries as hse_ai
//                   (a read-only role that can't see the stack's own secrets)
//   change keys:    also run any SQL (as the database owner) and deploy functions
// Every call is written to the activity log. Like the dashboard, it is only reachable on 127.0.0.1.
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import pg from 'pg';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { config } from './config.js';
import { controlPool, pool } from './db.js';
import { bad, notFound } from './errors.js';
import { logActivity, requireAdmin } from './admin-auth.js';
import { compile, FN_NAME_RE, publish } from './functions-store.js';
import { readLogs, saveVersion } from './routes/functions.js';
import { loadPolicies } from './routes/policies.js';
import { securityCheck } from './routes/security.js';

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const MAX_ROWS = 200;
const MAX_TEXT = 60_000;

const aiPool = config.aiDatabaseUrl
  ? new pg.Pool({ connectionString: config.aiDatabaseUrl, max: 3, application_name: 'hse-ai-read' })
  : null;
aiPool?.on('error', () => {});

interface Key {
  id: string;
  name: string;
  can_write: boolean;
}

// ---------------------------------------------------------------- helpers
function out(value: unknown) {
  let text = JSON.stringify(value, null, 1);
  if (text.length > MAX_TEXT) text = `${text.slice(0, MAX_TEXT)}\n… (cut: too long)`;
  return { content: [{ type: 'text' as const, text }] };
}
function fail(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

async function log(key: Key, action: string, detail: string) {
  await pool
    .query('INSERT INTO hse_dashboard.activity (admin_id, action, target) VALUES (NULL, $1, $2)', [
      `ai_${action}`,
      `${key.name}: ${detail}`.slice(0, 500),
    ])
    .catch(() => {});
}

const stripSemis = (sql: string) => sql.trim().replace(/;+\s*$/, '');

/** Read-only query as hse_ai: one statement only (prepared), read-only transaction, row cap. */
async function readQuery(sql: string) {
  if (!aiPool) throw new Error('AI queries are off: AI_DB_PASSWORD is missing (run sh scripts/update-env.sh)');
  const text = stripSemis(sql);
  if (!text) throw new Error('Empty query');
  const wrapped = /^\s*(select|with|values|table)\b/i.test(text) ? `SELECT * FROM (${text}) AS q LIMIT ${MAX_ROWS + 1}` : text;
  const c = await aiPool.connect();
  const name = `hse_ai_${randomBytes(6).toString('hex')}`;
  try {
    await c.query('BEGIN READ ONLY');
    await c.query(`SET LOCAL statement_timeout = '15s'`);
    const r = await c.query({ name, text: wrapped });
    const rows = r.rows ?? [];
    return { rows: rows.slice(0, MAX_ROWS), truncated: rows.length > MAX_ROWS, rowCount: Math.min(rows.length, MAX_ROWS) };
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    await c.query(`DEALLOCATE ${name}`).catch(() => {});
    c.release();
  }
}

/** Any SQL as the database owner (change keys only). One transaction; all-or-nothing. */
async function writeSql(sql: string) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL statement_timeout = '60s'`);
    const res = (await c.query(sql)) as unknown as pg.QueryResult | pg.QueryResult[];
    await c.query('COMMIT');
    const list = Array.isArray(res) ? res : [res];
    const last = list[list.length - 1]!;
    return {
      commands: list.map((x) => `${x.command ?? ''}${x.rowCount != null ? ` ${x.rowCount}` : ''}`.trim()),
      rows: (last.rows ?? []).slice(0, MAX_ROWS),
      truncated: (last.rows?.length ?? 0) > MAX_ROWS,
    };
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// ---------------------------------------------------------------- tools
function buildServer(key: Key): McpServer {
  const server = new McpServer(
    { name: `hse-bend (${config.projectName})`, version: '1.0.0' },
    {
      instructions:
        `You are connected to the HSE - BEnd backend of "${config.projectName}" (Supabase-compatible: Postgres with row-level ` +
        `security, auth, storage, functions, realtime, messaging). Tables for the app live in schema public. ` +
        (key.can_write
          ? 'This key may change things (execute_sql runs as the database owner, deploy_function goes live at once): ' +
            'explain what you will change and prefer small, reversible steps. When the project keeps migrations in a repo, ' +
            'write the SQL there as a new migration file instead of changing the database directly.'
          : 'This key is read-only.') +
        ' Never weaken access rules (RLS) without the user asking for it; run security_check after changes.',
    },
  );
  const ro = { readOnlyHint: true, openWorldHint: false };
  const tool = <T extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: T,
    annotations: Record<string, boolean>,
    fn: (args: z.infer<z.ZodObject<T>>) => Promise<ReturnType<typeof out> | ReturnType<typeof fail>>,
  ) =>
    server.registerTool(name, { description, inputSchema: shape, annotations }, (async (args: never) => {
      try {
        return await fn(args);
      } catch (e) {
        return fail((e as Error).message);
      }
    }) as never);

  tool('get_project', 'Project name, API URL, public (anon) key, environment and what this AI key may do.', {}, ro, async () => {
    await log(key, 'get_project', '');
    return out({
      project: config.projectName,
      apiUrl: config.apiExternalUrl,
      anonKey: config.anonKey,
      environment: config.env,
      thisKey: { name: key.name, canChange: key.can_write },
      clientLibraries: 'Use the official Supabase clients (supabase-js, supabase-swift, supabase-kt) with apiUrl + anonKey.',
    });
  });

  tool('list_tables', 'Tables in schema public with columns, access-rule status, rule count, realtime and row estimate.', {}, ro, async () => {
    await log(key, 'list_tables', '');
    const r = await pool.query(
      `SELECT c.relname AS name, c.relrowsecurity AS rls, GREATEST(c.reltuples, 0)::bigint AS rows_estimate,
              (SELECT count(*)::int FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS rules,
              EXISTS (SELECT 1 FROM pg_publication_tables p WHERE p.pubname = 'supabase_realtime' AND p.schemaname = 'public' AND p.tablename = c.relname) AS realtime,
              (SELECT string_agg(a.attname || ' ' || format_type(a.atttypid, a.atttypmod), ', ' ORDER BY a.attnum)
                 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`,
    );
    return out(r.rows);
  });

  tool(
    'describe_table',
    'Everything about one table in public: columns, primary key, foreign keys, indexes, triggers, access rules in plain words.',
    { table: z.string().max(63) },
    ro,
    async ({ table }) => {
      await log(key, 'describe_table', table);
      const oid = (await pool.query(`SELECT to_regclass('public.' || quote_ident($1))::oid AS oid`, [table])).rows[0]?.oid;
      if (!oid) return fail(`No table "${table}" in schema public`);
      const [cols, cons, idx, trg] = await Promise.all([
        pool.query(
          `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
                  pg_get_expr(d.adbin, d.adrelid) AS "default"
             FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
            WHERE a.attrelid = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
          [oid],
        ),
        pool.query(`SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = $1`, [oid]),
        pool.query(`SELECT indexrelid::regclass::text AS name, pg_get_indexdef(indexrelid) AS definition FROM pg_index WHERE indrelid = $1`, [oid]),
        pool.query(`SELECT tgname AS name, pg_get_triggerdef(oid) AS definition FROM pg_trigger WHERE tgrelid = $1 AND NOT tgisinternal`, [oid]),
      ]);
      const pol = (await loadPolicies()).tables.find((t) => t.name === table);
      return out({ table, rls: pol?.rls, columns: cols.rows, constraints: cons.rows, indexes: idx.rows, triggers: trg.rows, rules: pol?.policies });
    },
  );

  tool(
    'query',
    `Run one read-only SQL statement (SELECT / WITH / EXPLAIN / SHOW). Runs as a read-only role that sees the app's data ` +
      `(public tables with all rows, storage file lists, basic user columns) but not the stack's secrets. Max ${MAX_ROWS} rows, 15 s.`,
    { sql: z.string().min(1).max(20_000) },
    ro,
    async ({ sql }) => {
      await log(key, 'query', sql);
      return out(await readQuery(sql));
    },
  );

  tool('list_access_rules', 'All access rules (RLS) for tables, files and private realtime channels, in plain words, with risks.', {}, ro, async () => {
    await log(key, 'list_access_rules', '');
    const p = await loadPolicies();
    return out({ tables: p.tables, storage: p.storage, realtime: p.realtime });
  });

  tool('security_check', 'The Security check: tables without rules, risky rules, views / functions that bypass rules, admins without 2-step.', {}, ro, async () => {
    await log(key, 'security_check', '');
    return out(await securityCheck());
  });

  tool('list_functions', 'Server functions (/functions/v1/<name>): access, live version, last change.', {}, ro, async () => {
    await log(key, 'list_functions', '');
    const r = await pool.query(
      `SELECT name, access, active_version, timeout_s, memory_mb, service_key, updated_at FROM hse_dashboard.functions ORDER BY name`,
    );
    return out(r.rows);
  });

  tool('get_function', "One function's live source code, settings and versions (secret values are never shown).", { name: z.string().max(63) }, ro, async ({ name }) => {
    await log(key, 'get_function', name);
    const f = await pool.query(
      `SELECT name, access, active_version, timeout_s, memory_mb, service_key, draft FROM hse_dashboard.functions WHERE name = $1`,
      [name],
    );
    if (!f.rows[0]) return fail(`No function "${name}"`);
    const [live, versions, secrets] = await Promise.all([
      pool.query(`SELECT source FROM hse_dashboard.function_versions WHERE name = $1 AND version = $2`, [name, f.rows[0].active_version]),
      pool.query(`SELECT version, created_at, created_by FROM hse_dashboard.function_versions WHERE name = $1 ORDER BY version DESC LIMIT 20`, [name]),
      pool.query(`SELECT key FROM hse_dashboard.function_secrets WHERE name = $1 ORDER BY key`, [name]).catch(() => ({ rows: [] })),
    ]);
    const { draft, ...settings } = f.rows[0];
    return out({ ...settings, liveSource: live.rows[0]?.source ?? null, unsavedDraft: draft, versions: versions.rows, secretNames: secrets.rows.map((s) => s.key) });
  });

  tool('function_logs', "Recent log lines of a function (calls and console output).", { name: z.string().max(63), limit: z.number().int().min(1).max(200).default(50) }, ro, async ({ name, limit }) => {
    await log(key, 'function_logs', name);
    if (!FN_NAME_RE.test(name)) return fail('Bad function name');
    return out(await readLogs(name, limit));
  });

  tool('list_migrations', 'Database migrations applied: the stack’s own and the project’s.', {}, ro, async () => {
    await log(key, 'list_migrations', '');
    const q = (sql: string) => pool.query(sql).then((r) => r.rows).catch(() => []);
    return out({
      project: await q('SELECT version, checksum, applied_at FROM hse_platform.project_migrations ORDER BY version'),
      platform: await q('SELECT version, applied_at FROM hse_platform.migrations ORDER BY version'),
    });
  });

  tool('recent_activity', 'The dashboard activity log (who changed what, including AI assistants).', { limit: z.number().int().min(1).max(200).default(50) }, ro, async ({ limit }) => {
    await log(key, 'recent_activity', '');
    const r = await pool.query(
      `SELECT a.created_at, a.action, a.target, ad.email AS admin FROM hse_dashboard.activity a
         LEFT JOIN hse_dashboard.admins ad ON ad.id = a.admin_id ORDER BY a.id DESC LIMIT $1`,
      [limit],
    );
    return out(r.rows);
  });

  if (key.can_write) {
    const rw = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
    tool(
      'execute_sql',
      'Run SQL that changes the database (DDL / DML), as the database owner, in one transaction (all or nothing, 60 s). ' +
        'Powerful: tables in public get access rules (RLS) on automatically — add rules with CREATE POLICY. ' +
        'If the project keeps migrations in a repo, write a migration file there instead.',
      { sql: z.string().min(1).max(200_000) },
      rw,
      async ({ sql }) => {
        await log(key, 'execute_sql', sql);
        return out(await writeSql(sql));
      },
    );
    tool(
      'deploy_function',
      'Create or update a server function and make it live at once (/functions/v1/<name>). Source: TypeScript or JavaScript ' +
        'with Deno.serve(handler) or `export default (req) => Response`; imports: node built-ins and @supabase/supabase-js only. ' +
        'New functions are callable by signed-in users only (change access in the dashboard).',
      { name: z.string().max(63), source: z.string().min(1).max(512 * 1024) },
      rw,
      async ({ name, source }) => {
        if (!FN_NAME_RE.test(name)) return fail('Name: lowercase letters, digits, - and _ (max 63)');
        const result = await compile(source);
        if (!result.ok) return fail(`Not deployed: ${result.error}`);
        await pool.query(`INSERT INTO hse_dashboard.functions (name, access, draft) VALUES ($1, 'signed_in', $2) ON CONFLICT (name) DO NOTHING`, [name, source]);
        const version = await saveVersion(name, source, result.code, `AI: ${key.name}`);
        await publish();
        await log(key, 'deploy_function', `${name} v${version}`);
        return out({ ok: true, name, version, url: `${config.apiExternalUrl}/functions/v1/${name}` });
      },
    );
  }
  return server;
}

// ---------------------------------------------------------------- key check + per-key rate limit
const calls = new Map<string, { n: number; reset: number }>();

async function keyFrom(req: FastifyRequest): Promise<Key | null> {
  const h = req.headers.authorization;
  const token = typeof h === 'string' && /^Bearer\s+hse_ai_[A-Za-z0-9_-]{20,}$/.test(h) ? h.replace(/^Bearer\s+/, '') : null;
  if (!token) return null;
  const { rows } = await controlPool.query<Key>(
    `UPDATE hse_dashboard.ai_keys SET last_used_at = now()
      WHERE token_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
      RETURNING id, name, can_write`,
    [sha256(token)],
  );
  return rows[0] ?? null;
}

export async function mcpRoutes(app: FastifyInstance) {
  const handle = async (req: FastifyRequest, reply: FastifyReply) => {
    const key = await keyFrom(req);
    if (!key) return reply.code(401).header('WWW-Authenticate', 'Bearer').send({ error: 'AI access key missing, revoked or expired' });
    const now = Date.now();
    const c = calls.get(key.id);
    if (!c || c.reset < now) calls.set(key.id, { n: 1, reset: now + 60_000 });
    else if (++c.n > 120) return reply.code(429).send({ error: 'Too many calls (max 120 a minute per key)' });

    const server = buildServer(key);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  };
  app.post('/mcp', handle);
  app.get('/mcp', handle);
  app.delete('/mcp', handle);

  // ---- managing keys (dashboard admins; normal /api session + CSRF rules apply)
  app.get('/api/ai-keys', async () => {
    const r = await controlPool.query(
      `SELECT k.id, k.name, k.can_write, k.created_at, k.expires_at, k.last_used_at, k.revoked_at, a.email AS created_by
         FROM hse_dashboard.ai_keys k LEFT JOIN hse_dashboard.admins a ON a.id = k.created_by
        ORDER BY k.revoked_at IS NOT NULL, k.created_at DESC`,
    );
    return { keys: r.rows, available: !!aiPool };
  });

  app.post('/api/ai-keys', async (req) => {
    const admin = requireAdmin(req);
    const b = (req.body ?? {}) as { name?: unknown; canWrite?: unknown; days?: unknown };
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name || name.length > 60 || /[\u0000-\u001f]/.test(name)) throw bad('Give the key a name, e.g. "AI tool on my laptop"');
    const days = b.days === null || b.days === undefined ? null : Number(b.days);
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) throw bad('Expiry: 1 to 365 days, or never');
    // A key that can change things runs SQL with full rights: it must expire, within 30 days.
    if (b.canWrite === true && (days === null || days > 30))
      throw bad('A key that can change things must expire within 30 days (it has full database rights).');
    const token = `hse_ai_${randomBytes(32).toString('base64url')}`;
    const r = await controlPool.query(
      `INSERT INTO hse_dashboard.ai_keys (name, token_hash, can_write, created_by, expires_at)
       VALUES ($1, $2, $3, $4, CASE WHEN $5::int IS NULL THEN NULL ELSE now() + make_interval(days => $5::int) END) RETURNING id`,
      [name, sha256(token), b.canWrite === true, admin.id, days],
    );
    await logActivity(req, b.canWrite === true ? 'ai_key_created_write' : 'ai_key_created', name);
    return { id: r.rows[0].id, token };
  });

  app.delete('/api/ai-keys/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    const r = await controlPool.query(
      `UPDATE hse_dashboard.ai_keys SET revoked_at = now() WHERE id::text = $1 AND revoked_at IS NULL RETURNING name`,
      [id],
    );
    if (!r.rowCount) throw notFound('Key not found');
    await logActivity(req, 'ai_key_revoked', r.rows[0].name);
    return { ok: true };
  });
}
