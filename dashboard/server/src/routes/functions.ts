// Functions: create, edit, deploy (versioned), roll back, settings, secrets, logs, test.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { logActivity, requireAdmin } from '../admin-auth.js';
import { config } from '../config.js';
import { pool, projects } from '../db.js';
import { bad, notFound } from '../errors.js';
import { compile, encrypt, FN_NAME_RE, MAX_SOURCE, publish, RESERVED_SECRET, SECRET_KEY_RE } from '../functions-store.js';

const ACCESS = ['signed_in', 'api_key', 'public'] as const;

const STARTER = (name: string) => `// Runs at  POST /functions/v1/${name}
// You can use: Node built-ins (node:…), @supabase/supabase-js, and your secrets
// with Deno.env.get('NAME'). SUPABASE_URL / SUPABASE_ANON_KEY are always set.
import { createClient } from 'npm:@supabase/supabase-js@2';

Deno.serve(async (req: Request) => {
  const { name } = await req.json().catch(() => ({ name: 'world' }));

  // Act as the signed-in user (their access rules apply):
  // const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
  //   global: { headers: { Authorization: req.headers.get('Authorization')! } },
  // });

  return Response.json({ message: \`Hello \${name}!\` });
});
`;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function nameOf(req: FastifyRequest): string {
  const name = (req.params as { name?: string }).name ?? '';
  if (!FN_NAME_RE.test(name)) throw notFound('Function not found');
  return name;
}

async function mustExist(name: string) {
  const { rows } = await pool.query('SELECT * FROM hse_dashboard.functions WHERE name = $1', [name]);
  if (!rows[0]) throw notFound('Function not found');
  return rows[0] as {
    name: string; access: string; timeout_s: number; memory_mb: number; service_key: boolean;
    active_version: number | null; draft: string; created_at: string; updated_at: string;
  };
}

type LogLine = Record<string, unknown> & { t: string };
/** New live version of a function (already compiled). Returns the version number. */
export async function saveVersion(name: string, source: string, compiled: string, by: string): Promise<number> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT 1 FROM hse_dashboard.functions WHERE name = $1 FOR UPDATE', [name]);
    const { rows } = await c.query<{ v: number }>('SELECT coalesce(max(version), 0) + 1 AS v FROM hse_dashboard.function_versions WHERE name = $1', [name]);
    const version = rows[0]!.v;
    await c.query('INSERT INTO hse_dashboard.function_versions (name, version, source, compiled, created_by) VALUES ($1, $2, $3, $4, $5)', [name, version, source, compiled, by]);
    await c.query('UPDATE hse_dashboard.functions SET active_version = $2, draft = $3, updated_at = now() WHERE name = $1', [name, version, source]);
    await c.query('COMMIT');
    return version;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function readLogs(name: string, limit: number): Promise<LogLine[]> {
  const out: LogLine[] = [];
  for (const f of [`${name}.jsonl`, `${name}.jsonl.1`]) {
    let text: string;
    try {
      text = await readFile(join(config.functionLogsDir, f), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n').filter(Boolean).reverse();
    for (const l of lines) {
      try {
        out.push(JSON.parse(l) as LogLine);
      } catch {
        /* partial line */
      }
      if (out.length >= limit) return out;
    }
  }
  return out;
}

export async function functionsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/functions', async () => {
    const { rows } = await pool.query(
      `SELECT f.name, f.access, f.active_version, f.timeout_s, f.memory_mb, f.service_key, f.updated_at,
              (SELECT count(*)::int FROM hse_dashboard.function_versions v WHERE v.name = f.name) AS versions
       FROM hse_dashboard.functions f ORDER BY f.name`,
    );
    return { functions: rows, baseUrl: `${config.apiExternalUrl}/functions/v1` };
  });

  app.post('/api/functions', async (req) => {
    const b = obj(req.body);
    const name = String(b.name ?? '').trim();
    if (!FN_NAME_RE.test(name)) throw bad('Name: lowercase letters, digits, - and _ (start with a letter or digit, max 63)');
    const access = ACCESS.includes(b.access as never) ? String(b.access) : 'signed_in';
    try {
      await pool.query('INSERT INTO hse_dashboard.functions (name, access, draft) VALUES ($1, $2, $3)', [name, access, STARTER(name)]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw bad('A function with this name already exists');
      throw e;
    }
    await logActivity(req, 'function_created', name);
    return { ok: true, name };
  });

  app.get('/api/functions/:name', async (req) => {
    const name = nameOf(req);
    const fn = await mustExist(name);
    const [versions, secrets] = await Promise.all([
      pool.query('SELECT version, created_by, created_at FROM hse_dashboard.function_versions WHERE name = $1 ORDER BY version DESC', [name]),
      pool.query('SELECT key, updated_at FROM hse_dashboard.function_secrets WHERE name = $1 ORDER BY key', [name]),
    ]);
    return { fn, versions: versions.rows, secrets: secrets.rows, url: `${config.apiExternalUrl}/functions/v1/${name}` };
  });

  app.get('/api/functions/:name/versions/:version', async (req) => {
    const name = nameOf(req);
    const v = Number((req.params as { version: string }).version);
    const { rows } = await pool.query('SELECT version, source, created_by, created_at FROM hse_dashboard.function_versions WHERE name = $1 AND version = $2', [name, v]);
    if (!rows[0]) throw notFound('Version not found');
    return rows[0];
  });

  app.put('/api/functions/:name/draft', async (req) => {
    const name = nameOf(req);
    const source = String(obj(req.body).source ?? '');
    if (source.length > MAX_SOURCE) throw bad('The function is too large (max 512 KB)');
    const r = await pool.query('UPDATE hse_dashboard.functions SET draft = $2, updated_at = now() WHERE name = $1', [name, source]);
    if (!r.rowCount) throw notFound('Function not found');
    return { ok: true };
  });

  // Deploy = check + compile, store as a new version, make it live.
  app.post('/api/functions/:name/deploy', async (req, reply) => {
    const name = nameOf(req);
    await mustExist(name);
    const source = String(obj(req.body).source ?? '');
    const result = await compile(source);
    if (!result.ok) return reply.code(400).send({ error: result.error });
    const version = await saveVersion(name, source, result.code, requireAdmin(req).email);
    await publish();
    await logActivity(req, 'function_deployed', `${name} v${version}`);
    return { ok: true, version };
  });

  // Roll back / forward to any stored version.
  app.post('/api/functions/:name/activate', async (req) => {
    const name = nameOf(req);
    const v = Number(obj(req.body).version);
    const { rowCount } = await pool.query(
      `UPDATE hse_dashboard.functions f SET active_version = $2, updated_at = now()
       WHERE f.name = $1 AND EXISTS (SELECT 1 FROM hse_dashboard.function_versions v WHERE v.name = $1 AND v.version = $2)`,
      [name, v],
    );
    if (!rowCount) throw notFound('Version not found');
    await publish();
    await logActivity(req, 'function_version_activated', `${name} v${v}`);
    return { ok: true };
  });

  app.post('/api/functions/:name/undeploy', async (req) => {
    const name = nameOf(req);
    const r = await pool.query('UPDATE hse_dashboard.functions SET active_version = NULL, updated_at = now() WHERE name = $1', [name]);
    if (!r.rowCount) throw notFound('Function not found');
    await publish();
    await logActivity(req, 'function_undeployed', name);
    return { ok: true };
  });

  app.put('/api/functions/:name/settings', async (req) => {
    const name = nameOf(req);
    const b = obj(req.body);
    if (!ACCESS.includes(b.access as never)) throw bad('Choose who can call the function');
    const timeout = Number(b.timeout_s);
    const memory = Number(b.memory_mb);
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300) throw bad('Time limit: 1–300 seconds');
    if (!Number.isInteger(memory) || memory < 32 || memory > 1024) throw bad('Memory: 32–1024 MB');
    const r = await pool.query(
      'UPDATE hse_dashboard.functions SET access = $2, timeout_s = $3, memory_mb = $4, service_key = $5, updated_at = now() WHERE name = $1',
      [name, b.access, timeout, memory, b.service_key === true],
    );
    if (!r.rowCount) throw notFound('Function not found');
    await publish();
    await logActivity(req, 'function_settings', `${name}: ${b.access}, ${timeout}s, ${memory}MB, service key ${b.service_key === true ? 'on' : 'off'}`);
    return { ok: true };
  });

  app.put('/api/functions/:name/secrets', async (req) => {
    const name = nameOf(req);
    await mustExist(name);
    const b = obj(req.body);
    const key = String(b.key ?? '').trim();
    const value = String(b.value ?? '');
    if (!SECRET_KEY_RE.test(key)) throw bad('Secret name: CAPITAL_LETTERS, digits and _ (start with a letter)');
    if (RESERVED_SECRET.test(key)) throw bad('Names starting with SUPABASE_, HSE_, SB_ or NODE_ are reserved');
    if (!value || value.length > 16_384) throw bad('Value: 1 to 16,384 characters');
    await pool.query(
      `INSERT INTO hse_dashboard.function_secrets (name, key, value_enc) VALUES ($1, $2, $3)
       ON CONFLICT (name, key) DO UPDATE SET value_enc = EXCLUDED.value_enc, updated_at = now()`,
      [name, key, encrypt(value)],
    );
    await publish();
    await logActivity(req, 'function_secret_set', `${name}: ${key}`);
    return { ok: true };
  });

  app.delete('/api/functions/:name/secrets/:key', async (req) => {
    const name = nameOf(req);
    const key = (req.params as { key: string }).key;
    const r = await pool.query('DELETE FROM hse_dashboard.function_secrets WHERE name = $1 AND key = $2', [name, key]);
    if (!r.rowCount) throw notFound('Secret not found');
    await publish();
    await logActivity(req, 'function_secret_deleted', `${name}: ${key}`);
    return { ok: true };
  });

  app.delete('/api/functions/:name', async (req) => {
    const name = nameOf(req);
    const r = await pool.query('DELETE FROM hse_dashboard.functions WHERE name = $1', [name]);
    if (!r.rowCount) throw notFound('Function not found');
    await publish();
    await logActivity(req, 'function_deleted', name);
    return { ok: true };
  });

  app.get('/api/functions/:name/logs', async (req) => {
    const name = nameOf(req);
    const limit = Math.min(1000, Math.max(1, Number((req.query as { limit?: string }).limit) || 200));
    return { logs: await readLogs(name, limit) };
  });

  // Test call through the gateway, exactly like an app would call it.
  app.post('/api/functions/:name/test', async (req) => {
    const name = nameOf(req);
    await mustExist(name);
    const b = obj(req.body);
    const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(String(b.method)) ? String(b.method) : 'POST';
    const path = String(b.path ?? '').replace(/^\/*/, '');
    if (path.length > 500 || /[\s#]/.test(path)) throw bad('Invalid path');
    const as = String(b.as ?? 'service');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (as === 'service') Object.assign(headers, { apikey: config.serviceRoleKey, authorization: `Bearer ${config.serviceRoleKey}` });
    if (as === 'anon') Object.assign(headers, { apikey: config.anonKey, authorization: `Bearer ${config.anonKey}` });
    const body = method === 'GET' || method === 'DELETE' ? undefined : String(b.body ?? '');
    const started = Date.now();
    const r = await fetch(`${config.gatewayUrl}${projects.maybe()?.path ?? ''}/functions/v1/${name}${path ? `/${path}` : ''}`, {
      method, headers, body, signal: AbortSignal.timeout(320_000),
    });
    const text = await r.text();
    await logActivity(req, 'function_tested', name);
    return {
      status: r.status,
      ms: Date.now() - started,
      headers: Object.fromEntries([...r.headers].filter(([k]) => !k.startsWith('access-control') && k !== 'vary')),
      body: text.length > 65_536 ? `${text.slice(0, 65_536)}\n… (cut)` : text,
    };
  });
}
