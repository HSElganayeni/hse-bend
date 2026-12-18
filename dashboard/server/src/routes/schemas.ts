// Database page: schemas (which ones the API serves) and a read-only browser for any table,
// the stack's own (auth, storage…) included, with secrets hidden.
//
// Which schemas the API serves is a PostgREST setting kept in each environment's database
// (ALTER ROLE authenticator IN DATABASE … SET pgrst.db_schemas): every project decides for itself.
// Apps pick a schema other than public with supabase-js `.schema('api')` (Accept-Profile header).
import type { FastifyInstance } from 'fastify';
import { pool, ident, literal, NAME_RE } from '../db.js';
import { bad, notFound } from '../errors.js';
import { logActivity } from '../admin-auth.js';

const STACK = ['auth', 'storage', 'realtime', 'extensions', 'messaging', 'graphql', 'graphql_public', 'vault', 'information_schema', 'pgbouncer', 'cron'];
/** the stack's schemas that can be browsed (read only) */
const BROWSABLE_STACK = ['auth', 'storage', 'realtime', 'messaging', 'cron'];
const appSchema = (col: string) =>
  `(${col} NOT LIKE 'pg\\_%' AND ${col} NOT LIKE 'hse\\_%' AND ${col} <> ALL (ARRAY[${STACK.map(literal).join(', ')}]))`;
/** Columns whose values are never shown (passwords, tokens, keys, encrypted secrets…). */
const SECRET_COL = /pass|secret|token|hash|_enc$|^key$|_key$|otp|nonce|salt|code_challenge|recovery|confirmation|reauthentication|private/i;

async function appSchemas(): Promise<string[]> {
  const { rows } = await pool.query<{ n: string }>(`SELECT nspname AS n FROM pg_namespace WHERE ${appSchema('nspname')} ORDER BY nspname <> 'public', nspname`);
  return rows.map((r) => r.n);
}

/** The schemas the API serves in this environment (public first). */
export async function exposedSchemas(): Promise<string[]> {
  const { rows } = await pool.query<{ v: string | null }>(
    `SELECT (SELECT substr(c, length('pgrst.db_schemas=') + 1) FROM unnest(s.setconfig) c WHERE c LIKE 'pgrst.db\\_schemas=%') AS v
       FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
      WHERE d.datname = current_database() AND s.setrole = 'authenticator'::regrole`,
  );
  const v = rows.find((r) => r.v)?.v;
  const list = (v ?? 'public').split(',').map((x) => x.trim()).filter(Boolean);
  return ['public', ...list.filter((x) => x !== 'public')];
}

const reloadApi = () => pool.query(`NOTIFY pgrst, 'reload config'; NOTIFY pgrst, 'reload schema'`).catch(() => {});

export async function schemaRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/schemas', async () => {
    const [apps, exposed] = await Promise.all([appSchemas(), exposedSchemas()]);
    const { rows } = await pool.query<{ name: string; tables: number; functions: number }>(
      `SELECT n.nspname AS name,
              (SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r','p','v','m')) AS tables,
              (SELECT count(*)::int FROM pg_proc p WHERE p.pronamespace = n.oid) AS functions
         FROM pg_namespace n WHERE n.nspname = ANY($1) ORDER BY n.nspname <> 'public', n.nspname`,
      [[...apps, ...BROWSABLE_STACK]],
    );
    return {
      schemas: rows.map((r) => ({ ...r, app: apps.includes(r.name), exposed: exposed.includes(r.name) })),
    };
  });

  app.post('/api/schemas', async (req) => {
    const name = String((req.body as { name?: unknown } | undefined)?.name ?? '');
    if (!NAME_RE.test(name)) throw bad('Name: lowercase letters, numbers and _ (e.g. api)');
    if (name.startsWith('pg_') || name.startsWith('hse_') || STACK.includes(name)) throw bad('That name is used by the database or the stack');
    if ((await pool.query('SELECT 1 FROM pg_namespace WHERE nspname = $1', [name])).rowCount) throw bad(`There is already a schema "${name}"`);
    const s = ident(name);
    const me = (await pool.query<{ u: string }>('SELECT current_user AS u')).rows[0]!.u;
    // the same defaults as public: signed-in users and the server may use new tables (access rules decide which rows)
    await pool.query(`CREATE SCHEMA ${s};
      ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(me)} IN SCHEMA ${s} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO authenticated, service_role;
      ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(me)} IN SCHEMA ${s} GRANT USAGE, SELECT ON SEQUENCES TO authenticated, service_role;
      ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(me)} IN SCHEMA ${s} GRANT EXECUTE ON FUNCTIONS TO authenticated, service_role;`);
    if ((await pool.query(`SELECT 1 FROM pg_roles WHERE rolname = 'hse_definer'`)).rowCount) await pool.query(`GRANT USAGE ON SCHEMA ${s} TO hse_definer`);
    await logActivity(req, 'schema_created', name);
    return { ok: true };
  });

  app.put('/api/schemas/exposed', async (req) => {
    const want = (req.body as { schemas?: unknown } | undefined)?.schemas;
    if (!Array.isArray(want) || want.some((x) => typeof x !== 'string')) throw bad('Send the list of schemas');
    const apps = await appSchemas();
    const bad_ = (want as string[]).filter((x) => !apps.includes(x));
    if (bad_.length) throw bad(`Not one of your schemas: ${bad_.join(', ')} (the stack's own can't be served)`);
    const list = ['public', ...new Set((want as string[]).filter((x) => x !== 'public'))];
    const db = (await pool.query<{ d: string }>('SELECT current_database() AS d')).rows[0]!.d;
    // a setting of this environment, not a structure change: not recorded in Changes
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SET LOCAL hse.capture = 'off'`);
      for (const x of list) await c.query(`GRANT USAGE ON SCHEMA ${ident(x)} TO anon, authenticated, service_role`);
      await c.query(`ALTER ROLE authenticator IN DATABASE ${ident(db)} SET pgrst.db_schemas = ${literal(list.join(', '))}`);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
    await reloadApi();
    await logActivity(req, 'api_schemas_changed', list.join(', '));
    return { ok: true, exposed: list };
  });

  // ------------------------------------------------------------ read-only browser
  const browsable = async (schema: string) => {
    if (!BROWSABLE_STACK.includes(schema) && !(await appSchemas()).includes(schema)) throw notFound('Schema not found (or not browsable)');
  };

  app.get('/api/browse/:schema', async (req) => {
    const { schema } = req.params as { schema: string };
    await browsable(schema);
    const { rows } = await pool.query<{ name: string; kind: string; rows: number }>(
      `SELECT c.relname AS name, CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' ELSE 'table' END AS kind,
              greatest(c.reltuples, 0)::bigint::int AS rows
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m') ORDER BY c.relname`,
      [schema],
    );
    return { tables: rows };
  });

  app.get('/api/browse/:schema/:table', async (req) => {
    const { schema, table } = req.params as { schema: string; table: string };
    await browsable(schema);
    const q = (req.query ?? {}) as { offset?: string };
    const offset = Math.max(0, Math.min(Number(q.offset) || 0, 1_000_000));
    const cols = (
      await pool.query<{ name: string; type: string }>(
        `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
           FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r','p','v','m') AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
        [schema, table],
      )
    ).rows;
    if (!cols.length) throw notFound('Table not found');
    // the stack's settings tables keep (encrypted) secrets in a "value" column: hidden too
    const stack = BROWSABLE_STACK.includes(schema);
    const shown = cols.map((c) => ({ ...c, hidden: SECRET_COL.test(c.name) || /sha256/i.test(c.name) || (stack && c.name === 'value') }));
    const select = shown.map((c) => (c.hidden ? `(${ident(c.name)} IS NOT NULL) AS ${ident(c.name)}` : ident(c.name))).join(', ');
    const c = await pool.connect();
    try {
      await c.query('BEGIN READ ONLY');
      await c.query(`SET LOCAL statement_timeout = '5s'`);
      const { rows } = await c.query(`SELECT ${select} FROM ${ident(schema)}.${ident(table)} ORDER BY 1 LIMIT 51 OFFSET ${offset}`);
      await c.query('COMMIT');
      const clip = (v: unknown) => (typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}…` : v);
      return {
        columns: shown,
        rows: rows.slice(0, 50).map((r) =>
          Object.fromEntries(shown.map((col) => [col.name, col.hidden ? (r[col.name] ? '••••••' : null) : clip(typeof r[col.name] === 'object' && r[col.name] !== null && !(r[col.name] instanceof Date) ? JSON.stringify(r[col.name]) : r[col.name])])),
        ),
        more: rows.length > 50,
        offset,
      };
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  });
}
