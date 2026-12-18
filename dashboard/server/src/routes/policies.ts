// Access rules page: every row-level-security rule in one place — tables (public), files
// (storage.objects) and private realtime channels (realtime.messages) — explained in plain words,
// with risks flagged, plus custom rules (create / edit / delete).
import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { pool, ident } from '../db.js';
import { bad, notFound } from '../errors.js';
import { logActivity } from '../admin-auth.js';
import { securityCheck } from './security.js';

// Where custom rules may go. Nothing else (auth, the stack's own schemas…) is editable here.
const TARGETS: Record<string, { schema: string; table: string | null }> = {
  table: { schema: 'public', table: null }, // any table in public
  storage: { schema: 'storage', table: 'objects' },
  realtime: { schema: 'realtime', table: 'messages' },
};
const COMMANDS = ['ALL', 'SELECT', 'INSERT', 'UPDATE', 'DELETE'] as const;
const ROLES = ['anon', 'authenticated', 'public'] as const;
const NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;

interface PolicyRow {
  schema: string;
  table: string;
  name: string;
  command: string;
  roles: string[];
  permissive: string;
  using: string | null;
  check: string | null;
}

// ---------------------------------------------------------------- plain words
const ROLE_WORDS: Record<string, string> = {
  public: 'everyone (signed in or not)',
  anon: 'signed-out visitors',
  authenticated: 'signed-in users',
  service_role: 'server code',
};
const DO_WORDS: Record<string, string> = {
  ALL: 'read, add, change and delete',
  SELECT: 'read',
  INSERT: 'add',
  UPDATE: 'change',
  DELETE: 'delete',
};

function condition(expr: string | null, kind: 'table' | 'storage' | 'realtime'): string {
  if (expr === null) return '';
  const e = expr.replace(/\s+/g, ' ').trim();
  if (/^\(?true\)?$/i.test(e)) return kind === 'storage' ? 'any file' : kind === 'realtime' ? 'any channel' : 'all rows';
  const parts: string[] = [];
  const bucket = /bucket_id = '([^']+)'/.exec(e);
  if (bucket) parts.push(`files in bucket "${bucket[1]}"`);
  if (/foldername\(name\)\)\[1\] = .*auth\.uid\(\)/.test(e)) parts.push('only in their own folder');
  // user_id = auth.uid()  ·  user_id = ( SELECT auth.uid() AS uid)  ·  auth.uid() = user_id
  const owner = /(\w+) = \(?\s*(?:SELECT )?auth\.uid\(\)|auth\.uid\(\)(?: AS uid\))? = (\w+)/.exec(e);
  if (owner && !parts.length) parts.push(`only their own rows (${owner[1] ?? owner[2]})`);
  if (/realtime\.topic\(\)/.test(e)) {
    const topic = /realtime\.topic\(\) = \(?'([^']*)'(?:::text)?/.exec(e);
    parts.push(topic ? `channel "${topic[1]}${/auth\.uid/.test(e) ? '<their id>' : ''}"` : 'channels matching the rule');
  }
  if (/mfa_satisfied/.test(e)) parts.push('after 2-step verification');
  return parts.join(', ');
}

export function explain(p: PolicyRow, kind: 'table' | 'storage' | 'realtime'): string {
  const who = p.roles.map((r) => ROLE_WORDS[r] ?? r).join(' and ');
  if (p.permissive === 'RESTRICTIVE') {
    const c = condition(p.using ?? p.check, kind);
    return `Extra condition for ${who}: ${c || 'see SQL'}`;
  }
  const verb =
    kind === 'realtime'
      ? p.command === 'SELECT'
        ? 'receive on'
        : p.command === 'INSERT'
          ? 'send to'
          : `${DO_WORDS[p.command] ?? p.command.toLowerCase()}`
      : DO_WORDS[p.command] ?? p.command.toLowerCase();
  const what = condition(p.using ?? p.check, kind);
  return `${who[0]!.toUpperCase()}${who.slice(1)} can ${verb}${what ? ` ${what}` : ' rows matching the rule'}`;
}

function risks(p: PolicyRow): string[] {
  const out: string[] = [];
  const writes = ['ALL', 'INSERT', 'UPDATE', 'DELETE'].includes(p.command);
  const open = (x: string | null) => x !== null && /^\(?true\)?$/i.test(x.trim());
  const anyone = p.roles.includes('public') || p.roles.includes('anon');
  if (writes && anyone && (open(p.using) || open(p.check)))
    out.push('Anyone, even signed out, can change data with this rule');
  else if (writes && p.roles.includes('authenticated') && (open(p.using) || (p.command === 'INSERT' && open(p.check))))
    out.push("Every signed-in user can change everyone's data with this rule");
  if (/user_metadata|raw_user_meta_data/i.test(`${p.using} ${p.check}`))
    out.push('Uses details users can change themselves (user_metadata): use app_metadata instead');
  return out;
}

// ---------------------------------------------------------------- run one statement only
// Named (prepared) statements can't hold more than one command, so an expression can't smuggle
// in a second statement.
async function runOne(sqls: string[]) {
  const c = await pool.connect();
  const names: string[] = [];
  try {
    await c.query('BEGIN');
    for (const text of sqls) {
      const name = `hse_pol_${randomBytes(6).toString('hex')}`;
      names.push(name);
      await c.query({ name, text });
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw bad(`The database refused the rule: ${(e as Error).message}`);
  } finally {
    for (const n of names) await c.query(`DEALLOCATE ${n}`).catch(() => {});
    c.release();
  }
}

function target(kind: unknown, table: unknown): { schema: string; table: string; kind: 'table' | 'storage' | 'realtime' } {
  const t = TARGETS[String(kind)];
  if (!t) throw bad('Choose tables, storage or realtime');
  if (t.table) return { schema: t.schema, table: t.table, kind: kind as 'storage' | 'realtime' };
  if (typeof table !== 'string' || !NAME_RE.test(table)) throw bad('Choose a table');
  return { schema: 'public', table, kind: 'table' };
}

function policySql(
  t: { schema: string; table: string },
  b: { name?: unknown; command?: unknown; roles?: unknown; using?: unknown; check?: unknown; restrictive?: unknown },
): { name: string; sql: string } {
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name || name.length > 63 || /[\u0000-\u001f]/.test(name)) throw bad('Give the rule a name (up to 63 characters)');
  const command = String(b.command ?? '').toUpperCase();
  if (!(COMMANDS as readonly string[]).includes(command)) throw bad('Choose what the rule allows');
  const roles = Array.isArray(b.roles) ? b.roles.map(String) : [];
  if (!roles.length || roles.some((r) => !(ROLES as readonly string[]).includes(r))) throw bad('Choose who the rule is for');
  const using = typeof b.using === 'string' ? b.using.trim() : '';
  const check = typeof b.check === 'string' ? b.check.trim() : '';
  if (command === 'INSERT' && using) throw bad('An "add" rule only has a check condition (WITH CHECK)');
  if (command === 'INSERT' && !check) throw bad('An "add" rule needs a check condition');
  if (command !== 'INSERT' && !using) throw bad('Give the condition (which rows the rule covers)');
  if (command === 'SELECT' && check) throw bad('A "read" rule has no check condition');
  if (command === 'DELETE' && check) throw bad('A "delete" rule has no check condition');
  if (using.length > 4000 || check.length > 4000) throw bad('Condition too long');
  const sql =
    `CREATE POLICY ${ident(name)} ON ${ident(t.schema)}.${ident(t.table)}` +
    `${b.restrictive === true ? ' AS RESTRICTIVE' : ''} FOR ${command} TO ${roles.join(', ')}` +
    `${using ? ` USING (${using})` : ''}${check ? ` WITH CHECK (${check})` : ''}`;
  return { name, sql };
}

async function exists(schema: string, table: string, name: string) {
  const r = await pool.query('SELECT 1 FROM pg_policies WHERE schemaname = $1 AND tablename = $2 AND policyname = $3', [
    schema,
    table,
    name,
  ]);
  return r.rowCount === 1;
}

export async function loadPolicies() {
  const [tables, pols, buckets, issues] = await Promise.all([
    pool.query(
      `SELECT c.relname AS name, c.relrowsecurity AS rls,
              has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS anon_grant,
              has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE') AS auth_grant
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`,
    ),
    pool.query<PolicyRow>(
      `SELECT schemaname AS schema, tablename AS table, policyname AS name, cmd AS command, roles::text[] AS roles,
              permissive, qual AS using, with_check AS check
         FROM pg_policies
        WHERE schemaname = 'public' OR (schemaname = 'storage' AND tablename = 'objects')
           OR (schemaname = 'realtime' AND tablename = 'messages')
        ORDER BY schemaname, tablename, policyname`,
    ),
    pool.query(`SELECT id, public FROM storage.buckets ORDER BY id`).catch(() => ({ rows: [] })),
    securityCheck(),
  ]);
  const shape = (p: PolicyRow, kind: 'table' | 'storage' | 'realtime') => ({
    name: p.name,
    command: p.command,
    roles: p.roles,
    restrictive: p.permissive === 'RESTRICTIVE',
    using: p.using,
    check: p.check,
    summary: explain(p, kind),
    risks: risks(p),
    bucket: kind === 'storage' ? (/bucket_id = '([^']+)'/.exec(`${p.using ?? ''} ${p.check ?? ''}`)?.[1] ?? null) : undefined,
  });
  return {
    tables: tables.rows.map((t) => ({
      name: t.name,
      rls: t.rls,
      reachable: t.anon_grant || t.auth_grant,
      policies: pols.rows.filter((p) => p.schema === 'public' && p.table === t.name).map((p) => shape(p, 'table')),
    })),
    storage: {
      buckets: buckets.rows,
      policies: pols.rows.filter((p) => p.schema === 'storage').map((p) => shape(p, 'storage')),
    },
    realtime: { policies: pols.rows.filter((p) => p.schema === 'realtime').map((p) => shape(p, 'realtime')) },
    issues,
  };
}

export async function policiesRoutes(app: FastifyInstance) {
  app.get('/api/policies', async () => loadPolicies());

  // Create, or replace (when `replace` names an existing rule) — in one transaction.
  app.post('/api/policies', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const t = target(b.kind, b.table);
    if (t.kind === 'table') {
      const r = await pool.query(
        `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = $1 AND c.relkind IN ('r','p')`,
        [t.table],
      );
      if (!r.rowCount) throw notFound('Table not found');
    }
    const { name, sql } = policySql(t, b);
    const replace = typeof b.replace === 'string' ? b.replace : null;
    if (replace && !(await exists(t.schema, t.table, replace))) throw notFound('Rule not found');
    if ((!replace || replace !== name) && (await exists(t.schema, t.table, name))) throw bad('A rule with that name already exists');
    await runOne([...(replace ? [`DROP POLICY ${ident(replace)} ON ${ident(t.schema)}.${ident(t.table)}`] : []), sql]);
    await logActivity(req, replace ? 'policy_changed' : 'policy_added', `${t.schema}.${t.table}:${name}`);
    return { ok: true };
  });

  app.delete('/api/policies', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const t = target(b.kind, b.table);
    const name = typeof b.name === 'string' ? b.name : '';
    if (!(await exists(t.schema, t.table, name))) throw notFound('Rule not found');
    await pool.query(`DROP POLICY ${ident(name)} ON ${ident(t.schema)}.${ident(t.table)}`);
    await logActivity(req, 'policy_deleted', `${t.schema}.${t.table}:${name}`);
    return { ok: true };
  });

  // Try a condition without saving it: is it valid SQL for this table?
  app.post('/api/policies/check', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const t = target(b.kind, b.table);
    const expr = typeof b.expr === 'string' ? b.expr.trim() : '';
    if (!expr || expr.length > 4000) throw bad('Write a condition');
    const c = await pool.connect();
    const name = `hse_chk_${randomBytes(6).toString('hex')}`;
    try {
      await c.query('BEGIN');
      // EXPLAIN only plans the query: the condition is checked, never run.
      await c.query({ name, text: `EXPLAIN SELECT 1 FROM ${ident(t.schema)}.${ident(t.table)} WHERE (${expr})` });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.query(`DEALLOCATE ${name}`).catch(() => {});
      c.release();
    }
  });
}
