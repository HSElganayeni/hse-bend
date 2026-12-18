// Database page: database functions (SQL / PL/pgSQL, callable as /rest/v1/rpc/<name>) and triggers,
// in the app's own schemas (public, private, … — not the stack's: auth, storage, hse_*…).
// The stack's own triggers (hse_*: webhooks, realtime) are managed on their pages and not listed here.
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { pool, ident, literal, NAME_RE } from '../db.js';
import { bad, notFound } from '../errors.js';
import { logActivity } from '../admin-auth.js';

const STACK = ['auth', 'storage', 'realtime', 'extensions', 'messaging', 'graphql', 'graphql_public', 'vault', 'information_schema', 'pgbouncer', 'cron'];
/** SQL condition: the schema (column `col`) is one of the app's own. */
const appSchema = (col: string) =>
  `(${col} NOT LIKE 'pg\\_%' AND ${col} NOT LIKE 'hse\\_%' AND ${col} <> ALL (ARRAY[${STACK.map(literal).join(', ')}]))`;

const LANGS = ['plpgsql', 'sql'] as const;
const VOLATILITY = { volatile: 'VOLATILE', stable: 'STABLE', immutable: 'IMMUTABLE' } as const;
const ACCESS = ['none', 'authenticated', 'anon'] as const;
type Access = (typeof ACCESS)[number];

async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}
const reload = () => pool.query(`NOTIFY pgrst, 'reload schema'`).catch(() => {});
/** Postgres errors become a plain 400 with the database's own words. */
const explain = (e: unknown, what: string) => {
  const pe = e as { code?: string; message?: string; position?: string };
  if (pe.code && /^[0-9A-Z]{5}$/.test(pe.code) && !pe.code.startsWith('08')) return bad(`${what}: ${pe.message}`);
  return e;
};
/** A $tag$ … $tag$ quote that the body itself doesn't contain. */
function dollar(body: string): string {
  let tag = 'hse';
  for (let i = 0; body.includes(`$${tag}$`); i++) tag = `hse${i}`;
  return `$${tag}$${body}$${tag}$`;
}
/** Argument / return type lists are SQL the admin writes; one statement only. */
function sqlPart(v: unknown, what: string, max = 1000): string {
  const s = typeof v === 'string' ? v.trim() : '';
  if (s.length > max) throw bad(`${what} is too long`);
  if (/;|--|\/\*|\$\$/.test(s)) throw bad(`${what} can't contain ; -- /* or $$`);
  return s;
}

async function appSchemas(): Promise<string[]> {
  const { rows } = await pool.query<{ n: string }>(`SELECT nspname AS n FROM pg_namespace WHERE ${appSchema('nspname')} ORDER BY nspname <> 'public', nspname`);
  return rows.map((r) => r.n);
}

// ---------------------------------------------------------------- functions
interface FnRow {
  oid: number;
  schema: string;
  name: string;
  args: string;
  identity: string;
  returns: string;
  language: string;
  security_definer: boolean;
  /** owner is the database superuser (a definer then runs with full rights) */
  full_rights: boolean;
  volatility: string;
  body: string;
  search_path: string | null;
  comment: string | null;
  anon: boolean;
  authenticated: boolean;
  is_trigger: boolean;
  triggers: { table: string; name: string }[];
}

async function listFunctions(): Promise<FnRow[]> {
  const { rows } = await pool.query<FnRow>(
    `SELECT p.oid::int AS oid, n.nspname AS schema, p.proname AS name,
            pg_get_function_arguments(p.oid) AS args, pg_get_function_identity_arguments(p.oid) AS identity,
            pg_get_function_result(p.oid) AS returns, l.lanname AS language, p.prosecdef AS security_definer,
            (SELECT r.rolsuper FROM pg_roles r WHERE r.oid = p.proowner) AS full_rights,
            CASE p.provolatile WHEN 'i' THEN 'immutable' WHEN 's' THEN 'stable' ELSE 'volatile' END AS volatility,
            p.prosrc AS body,
            (SELECT substr(c, length('search_path=') + 1) FROM unnest(p.proconfig) c WHERE c LIKE 'search\\_path=%') AS search_path,
            obj_description(p.oid, 'pg_proc') AS comment,
            has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
            has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
            p.prorettype = 'trigger'::regtype AS is_trigger,
            coalesce((SELECT json_agg(json_build_object('table', tc.relname, 'name', t.tgname) ORDER BY tc.relname, t.tgname)
                        FROM pg_trigger t JOIN pg_class tc ON tc.oid = t.tgrelid
                       WHERE t.tgfoid = p.oid AND NOT t.tgisinternal), '[]') AS triggers
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_language l ON l.oid = p.prolang
      WHERE p.prokind = 'f' AND ${appSchema('n.nspname')}
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        AND p.proname NOT LIKE 'hse\\_wh\\_%'
      ORDER BY n.nspname <> 'public', n.nspname, p.proname, 2`,
  );
  return rows;
}

interface FnSpec {
  schema?: unknown;
  name?: unknown;
  args?: unknown;
  returns?: unknown;
  language?: unknown;
  body?: unknown;
  security?: unknown;
  volatility?: unknown;
  access?: unknown;
  searchPath?: unknown;
  comment?: unknown;
  /** the function being edited (its oid) */
  oid?: unknown;
}

async function saveFunction(b: FnSpec): Promise<{ schema: string; name: string; identity: string }> {
  const schema = String(b.schema ?? 'public');
  if (!(await appSchemas()).includes(schema)) throw bad('Choose one of your schemas (public, …)');
  const name = String(b.name ?? '');
  if (!NAME_RE.test(name)) throw bad('Name: lowercase letters, numbers and _ (e.g. order_total)');
  if (name.startsWith('hse_wh_')) throw bad('Names starting with hse_wh_ are used by webhooks');
  const args = sqlPart(b.args, 'Arguments');
  const returns = sqlPart(b.returns, 'Returns', 300);
  if (!returns) throw bad('Say what it returns (e.g. integer, void, trigger, setof orders)');
  const language = String(b.language ?? 'plpgsql');
  if (!LANGS.includes(language as (typeof LANGS)[number])) throw bad('Language: plpgsql or sql');
  const body = typeof b.body === 'string' ? b.body : '';
  if (!body.trim()) throw bad('The function needs a body');
  if (body.length > 100_000) throw bad('The body is too long');
  // definer: runs as hse_definer (limited, migration 017); definer_full: as the superuser (owner kept)
  const definer = b.security === 'definer' || b.security === 'definer_full';
  const full = b.security === 'definer_full';
  const vol = VOLATILITY[String(b.volatility ?? 'volatile') as keyof typeof VOLATILITY];
  if (!vol) throw bad('Volatility: volatile, stable or immutable');
  const access = (ACCESS.includes(b.access as Access) ? b.access : 'authenticated') as Access;
  const sp = b.searchPath === null || b.searchPath === undefined ? null : String(b.searchPath).trim();
  if (sp !== null && !/^(""|''|[a-z_][a-z0-9_]*(\s*,\s*[a-z_][a-z0-9_]*)*)?$/.test(sp)) throw bad('Search path: schema names separated by commas, or empty');
  const comment = typeof b.comment === 'string' ? b.comment.trim().slice(0, 500) : '';

  const target = `${ident(schema)}.${ident(name)}`;
  const create = (replace: boolean) =>
    `CREATE ${replace ? 'OR REPLACE ' : ''}FUNCTION ${target}(${args}) RETURNS ${returns} LANGUAGE ${language} ${vol}` +
    `${definer ? ' SECURITY DEFINER' : ''}${sp !== null ? ` SET search_path = ${sp === '' || sp === '""' || sp === "''" ? "''" : sp}` : ''}\nAS ${dollar(body)}`;

  return tx(async (c) => {
    const editing = b.oid !== undefined && b.oid !== null;
    const old = editing ? (await listFunctionsIn(c)).find((f) => f.oid === Number(b.oid)) : undefined;
    if (b.oid !== undefined && b.oid !== null && !old) throw notFound('Function not found (changed meanwhile?)');
    try {
      await c.query('SAVEPOINT hse_fn');
      try {
        // a new one never silently replaces an existing function with the same name and arguments
        await c.query(create(editing));
      } catch (e) {
        // a different return type can't be replaced in place: drop and create (fails if something depends on it)
        if ((e as { code?: string }).code !== '42P13' || !old) throw e;
        await c.query('ROLLBACK TO SAVEPOINT hse_fn');
        await c.query(`DROP FUNCTION ${ident(old.schema)}.${ident(old.name)}(${old.identity})`);
        await c.query(create(false));
      }
    } catch (e) {
      if ((e as { code?: string }).code === '42723') throw bad(`A function ${name} with these arguments already exists: open it to change it, or pick another name`);
      throw explain(e, "Couldn't save the function");
    }
    const { rows } = await c.query<{ oid: number; identity: string }>(
      `SELECT p.oid::int AS oid, pg_get_function_identity_arguments(p.oid) AS identity FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = $1 AND p.proname = $2 ORDER BY p.oid DESC`,
      [schema, name],
    );
    const made = rows.find((r) => old && r.oid === old.oid) ?? rows[0]!;
    const sig = `${target}(${made.identity})`;
    // renamed, moved or new arguments: the old one goes (same transaction)
    if (old && old.oid !== made.oid && !(old.schema === schema && old.name === name && old.identity === made.identity)) {
      try {
        await c.query(`DROP FUNCTION ${ident(old.schema)}.${ident(old.name)}(${old.identity})`);
      } catch (e) {
        throw explain(e, `The old ${old.name}(${old.identity}) can't be removed`);
      }
    }
    const { rows: own } = await c.query<{ owner: string }>(`SELECT pg_get_userbyid(proowner) AS owner FROM pg_proc WHERE oid = $1`, [made.oid]);
    const me = (await c.query<{ u: string }>('SELECT current_user AS u')).rows[0]!.u;
    const owner = definer && !full ? 'hse_definer' : me;
    if (owner === 'hse_definer') await definerCanUseAppSchemas(c);
    if (own[0]?.owner !== owner) await c.query(`ALTER FUNCTION ${sig} OWNER TO ${ident(owner)}`);
    await c.query(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC, anon, authenticated`);
    await c.query(`GRANT EXECUTE ON FUNCTION ${sig} TO service_role`);
    if (access !== 'none') await c.query(`GRANT EXECUTE ON FUNCTION ${sig} TO authenticated`);
    if (access === 'anon') await c.query(`GRANT EXECUTE ON FUNCTION ${sig} TO anon`);
    await c.query(`COMMENT ON FUNCTION ${sig} IS ${comment ? literal(comment) : 'NULL'}`);
    return { schema, name, identity: made.identity };
  });
}
/** hse_definer may use every app schema, also ones made after migration 017 (not recorded as a change). */
async function definerCanUseAppSchemas(c: pg.PoolClient): Promise<void> {
  const { rows } = await c.query<{ n: string }>(`SELECT nspname AS n FROM pg_namespace WHERE ${appSchema('nspname')}`);
  await c.query(`SET LOCAL hse.capture = 'off'`);
  for (const { n } of rows) {
    await c.query(`GRANT USAGE ON SCHEMA ${ident(n)} TO hse_definer`);
    await c.query(`GRANT ALL ON ALL TABLES IN SCHEMA ${ident(n)} TO hse_definer`);
    await c.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA ${ident(n)} TO hse_definer`);
  }
  await c.query(`SET LOCAL hse.capture = ''`);
}
// the same list, inside a transaction
async function listFunctionsIn(c: pg.PoolClient): Promise<{ oid: number; schema: string; name: string; identity: string }[]> {
  const { rows } = await c.query(
    `SELECT p.oid::int AS oid, n.nspname AS schema, p.proname AS name, pg_get_function_identity_arguments(p.oid) AS identity
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE p.prokind = 'f' AND ${appSchema('n.nspname')}
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
        AND p.proname NOT LIKE 'hse\\_wh\\_%'`,
  );
  return rows;
}

// ---------------------------------------------------------------- triggers
interface TrgRow {
  oid: number;
  schema: string;
  table: string;
  name: string;
  timing: 'BEFORE' | 'AFTER' | 'INSTEAD OF';
  events: string[];
  columns: string[];
  level: 'row' | 'statement';
  function: string;
  enabled: boolean;
  condition: string | null;
  definition: string;
}

async function listTriggers(): Promise<TrgRow[]> {
  const { rows } = await pool.query<TrgRow & { type: number }>(
    `SELECT t.oid::int AS oid, n.nspname AS schema, c.relname AS table, t.tgname AS name, t.tgtype::int AS type,
            fn.nspname || '.' || p.proname AS function, t.tgenabled <> 'D' AS enabled,
            pg_get_triggerdef(t.oid) AS definition,
            coalesce((SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a
                       WHERE a.attrelid = t.tgrelid AND a.attnum = ANY (t.tgattr)), '{}') AS columns
       FROM pg_trigger t
       JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace fn ON fn.oid = p.pronamespace
      WHERE NOT t.tgisinternal AND ${appSchema('n.nspname')} AND t.tgname NOT LIKE 'hse\\_%' AND ${appSchema('fn.nspname')}
      ORDER BY n.nspname <> 'public', n.nspname, c.relname, t.tgname`,
  );
  // tgtype bits: 1 row, 2 before, 4 insert, 8 delete, 16 update, 32 truncate, 64 instead
  return rows.map(({ type, ...r }) => ({
    ...r,
    level: type & 1 ? 'row' : 'statement',
    timing: type & 64 ? 'INSTEAD OF' : type & 2 ? 'BEFORE' : 'AFTER',
    events: [type & 4 && 'INSERT', type & 16 && 'UPDATE', type & 8 && 'DELETE', type & 32 && 'TRUNCATE'].filter(Boolean) as string[],
    condition: /\bWHEN \((.*)\) EXECUTE FUNCTION/s.exec(r.definition)?.[1] ?? null,
  }));
}

interface TrgSpec {
  schema?: unknown;
  table?: unknown;
  name?: unknown;
  timing?: unknown;
  events?: unknown;
  columns?: unknown;
  level?: unknown;
  function?: unknown;
  condition?: unknown;
  /** the trigger being edited */
  oid?: unknown;
}

async function saveTrigger(b: TrgSpec): Promise<void> {
  const schema = String(b.schema ?? 'public');
  if (!(await appSchemas()).includes(schema)) throw bad('Choose one of your schemas');
  const table = String(b.table ?? '');
  const tbl = await pool.query(
    `SELECT c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','v')`,
    [schema, table],
  );
  if (!tbl.rowCount) throw bad('Choose a table');
  const name = String(b.name ?? '');
  if (!NAME_RE.test(name)) throw bad('Name: lowercase letters, numbers and _');
  if (name.startsWith('hse_')) throw bad('Names starting with hse_ are used by the stack (webhooks, realtime)');
  const timing = String(b.timing ?? '');
  if (!['BEFORE', 'AFTER', 'INSTEAD OF'].includes(timing)) throw bad('When: before, after or instead of');
  const events = Array.isArray(b.events) ? b.events.map(String) : [];
  if (!events.length || events.some((e) => !['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'].includes(e))) throw bad('Pick at least one event');
  const level = b.level === 'statement' ? 'STATEMENT' : 'ROW';
  const columns = Array.isArray(b.columns) ? b.columns.map(String) : [];
  if (columns.some((x) => !NAME_RE.test(x))) throw bad('Unknown column');
  const fn = String(b.function ?? '');
  const fm = /^([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)$/.exec(fn);
  if (!fm) throw bad('Choose the function it runs');
  const isTrg = await pool.query(
    `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = $1 AND p.proname = $2 AND p.prorettype = 'trigger'::regtype AND p.pronargs = 0`,
    [fm[1], fm[2]],
  );
  if (!isTrg.rowCount) throw bad(`${fn} isn't a trigger function (it must return trigger and take no arguments)`);
  const condition = sqlPart(b.condition, 'Condition', 2000);
  const ev = events.map((e) => (e === 'UPDATE' && columns.length ? `UPDATE OF ${columns.map(ident).join(', ')}` : e)).join(' OR ');
  const on = `${ident(schema)}.${ident(table)}`;
  const sql =
    `CREATE TRIGGER ${ident(name)} ${timing} ${ev} ON ${on} FOR EACH ${level}` +
    `${condition ? ` WHEN (${condition})` : ''} EXECUTE FUNCTION ${ident(fm[1]!)}.${ident(fm[2]!)}()`;

  await tx(async (c) => {
    if (b.oid !== undefined && b.oid !== null) {
      const t = (await listTriggers()).find((x) => x.oid === Number(b.oid));
      if (!t) throw notFound('Trigger not found (changed meanwhile?)');
      await c.query(`DROP TRIGGER ${ident(t.name)} ON ${ident(t.schema)}.${ident(t.table)}`);
    }
    try {
      await c.query(sql);
    } catch (e) {
      throw explain(e, "Couldn't save the trigger");
    }
  });
}

async function trigger(oid: number): Promise<TrgRow> {
  const t = (await listTriggers()).find((x) => x.oid === oid);
  if (!t) throw notFound('Trigger not found');
  return t;
}

// ---------------------------------------------------------------- routes
export async function dbCodeRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/db-functions', async () => {
    const [functions, schemas] = await Promise.all([listFunctions(), appSchemas()]);
    return { functions, schemas };
  });

  app.post('/api/db-functions', async (req) => {
    const r = await saveFunction((req.body ?? {}) as FnSpec);
    await reload();
    await logActivity(req, 'db_function_saved', `${r.schema}.${r.name}(${r.identity})`);
    return { ok: true, ...r };
  });

  app.delete('/api/db-functions/:oid', async (req) => {
    const oid = Number((req.params as { oid: string }).oid);
    const f = (await listFunctions()).find((x) => x.oid === oid);
    if (!f) throw notFound('Function not found');
    if (f.triggers.length) throw bad(`Triggers use it: ${f.triggers.map((t) => `${t.name} on ${t.table}`).join(', ')}. Delete them first.`);
    try {
      await pool.query(`DROP FUNCTION ${ident(f.schema)}.${ident(f.name)}(${f.identity})`);
    } catch (e) {
      throw explain(e, "Couldn't delete it");
    }
    await reload();
    await logActivity(req, 'db_function_deleted', `${f.schema}.${f.name}(${f.identity})`);
    return { ok: true };
  });

  app.get('/api/db-triggers', async () => {
    const [triggers, schemas, tables] = await Promise.all([
      listTriggers(),
      appSchemas(),
      pool.query<{ schema: string; name: string; columns: string[] }>(
        `SELECT n.nspname AS schema, c.relname AS name,
                array(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum) AS columns
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relkind IN ('r','p') AND ${appSchema('n.nspname')} ORDER BY n.nspname <> 'public', n.nspname, c.relname`,
      ),
    ]);
    return { triggers, schemas, tables: tables.rows };
  });

  app.post('/api/db-triggers', async (req) => {
    const b = (req.body ?? {}) as TrgSpec;
    await saveTrigger(b);
    await logActivity(req, 'db_trigger_saved', `${String(b.name)} on ${String(b.schema ?? 'public')}.${String(b.table)}`);
    return { ok: true };
  });

  app.post('/api/db-triggers/:oid/enabled', async (req) => {
    const t = await trigger(Number((req.params as { oid: string }).oid));
    const on = (req.body as { enabled?: unknown } | undefined)?.enabled === true;
    await pool.query(`ALTER TABLE ${ident(t.schema)}.${ident(t.table)} ${on ? 'ENABLE' : 'DISABLE'} TRIGGER ${ident(t.name)}`);
    await logActivity(req, on ? 'db_trigger_enabled' : 'db_trigger_disabled', `${t.name} on ${t.schema}.${t.table}`);
    return { ok: true };
  });

  app.delete('/api/db-triggers/:oid', async (req) => {
    const t = await trigger(Number((req.params as { oid: string }).oid));
    await pool.query(`DROP TRIGGER ${ident(t.name)} ON ${ident(t.schema)}.${ident(t.table)}`);
    await logActivity(req, 'db_trigger_deleted', `${t.name} on ${t.schema}.${t.table}`);
    return { ok: true };
  });
}
