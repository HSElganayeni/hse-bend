// Table editor API: tables, columns, rows, row-level security and policies (schema "public").
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { pool, ident, literal, NAME_RE } from '../db.js';
import { bad, notFound } from '../errors.js';
import { logActivity } from '../admin-auth.js';
import { enumNames } from './database.js';

export const COLUMN_TYPES: Record<string, string> = {
  text: 'text',
  varchar: 'character varying',
  int2: 'smallint',
  int4: 'integer',
  int8: 'bigint',
  numeric: 'numeric',
  float4: 'real',
  float8: 'double precision',
  bool: 'boolean',
  uuid: 'uuid',
  date: 'date',
  time: 'time without time zone',
  timetz: 'time with time zone',
  timestamp: 'timestamp without time zone',
  timestamptz: 'timestamp with time zone',
  interval: 'interval',
  jsonb: 'jsonb',
  json: 'json',
  bytea: 'bytea',
  inet: 'inet',
  'text[]': 'text[]',
  'int4[]': 'integer[]',
  'int8[]': 'bigint[]',
  'numeric[]': 'numeric[]',
  'uuid[]': 'uuid[]',
  'bool[]': 'boolean[]',
  'jsonb[]': 'jsonb[]',
};

interface ColumnSpec {
  name: string;
  type: string;
  nullable?: boolean;
  unique?: boolean;
  default?: { kind: 'none' | 'now' | 'uuid' | 'auth_uid' | 'value'; value?: string };
  references?: Reference | null;
}
/** A link to another table's column (foreign key). table "auth.users" = the app's users. */
interface Reference {
  table: string;
  column: string;
  onDelete?: 'cascade' | 'set null' | 'restrict' | 'no action';
}

interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  is_identity: boolean;
  is_generated: boolean; // worked out by the database from other columns: never written
  is_pk: boolean;
  unique: boolean;
  enum_values: string[] | null;
}

const POLICY_TEMPLATES = ['owner_all', 'authenticated_read', 'authenticated_write', 'public_read', 'require_mfa'] as const;
type Template = (typeof POLICY_TEMPLATES)[number];

function tableName(params: unknown): string {
  const name = (params as { name?: string }).name ?? '';
  if (!name || name.length > 63) throw notFound('Table not found');
  return name;
}

async function assertTable(name: string, db: pg.Pool | pg.PoolClient = pool): Promise<void> {
  const { rows } = await db.query(
    `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = $1 AND c.relkind IN ('r','p')`,
    [name],
  );
  if (!rows.length) throw notFound('Table not found');
}

async function columnsOf(name: string, db: pg.Pool | pg.PoolClient = pool): Promise<ColumnInfo[]> {
  const { rows } = await db.query<ColumnInfo>(
    `SELECT a.attname AS name,
            format_type(a.atttypid, a.atttypmod) AS type,
            NOT a.attnotnull AS nullable,
            pg_get_expr(d.adbin, d.adrelid) AS default,
            a.attidentity <> '' AS is_identity,
            a.attgenerated <> '' AS is_generated,
            COALESCE(a.attnum = ANY(i.indkey), false) AS is_pk,
            EXISTS (SELECT 1 FROM pg_constraint u WHERE u.conrelid = c.oid AND u.contype = 'u'
                      AND u.conkey = ARRAY[a.attnum]::int2[]) AS unique,
            (SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = a.atttypid) AS enum_values
     FROM pg_attribute a
     JOIN pg_class c ON c.oid = a.attrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     LEFT JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
     WHERE n.nspname = 'public' AND c.relname = $1 AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum`,
    [name],
  );
  return rows;
}

/** Designer type key → SQL type: a built-in one, or one of the project's enums (Database page). */
function typeSql(key: string, enums: Set<string>): string | null {
  return COLUMN_TYPES[key] ?? (enums.has(key) ? `public.${ident(key)}` : null);
}

function columnSql(col: ColumnSpec, enums: Set<string>): string {
  if (!NAME_RE.test(col.name ?? '')) throw bad(`Invalid column name "${col.name}" — use lowercase letters, numbers, _`);
  const type = typeSql(col.type, enums);
  if (!type) throw bad(`Unknown type "${col.type}"`);
  let sql = `${ident(col.name)} ${type}`;
  const d = col.default;
  if (d && d.kind !== 'none') {
    if (d.kind === 'now') sql += ' DEFAULT now()';
    else if (d.kind === 'uuid') sql += ' DEFAULT gen_random_uuid()';
    else if (d.kind === 'auth_uid') sql += ' DEFAULT auth.uid()';
    else if (d.kind === 'value' && typeof d.value === 'string') sql += ` DEFAULT ${literal(d.value)}::${type}`;
  }
  if (col.nullable === false) sql += ' NOT NULL';
  if (col.unique) sql += ' UNIQUE';
  if (col.references) sql += ` ${referenceSql(col.references)}`;
  return sql;
}

const ON_DELETE = ['cascade', 'set null', 'restrict', 'no action'] as const;
function referenceSql(r: Reference): string {
  const onDelete = r.onDelete && ON_DELETE.includes(r.onDelete) ? r.onDelete : 'no action';
  if (r.table === 'auth.users') {
    if (r.column !== 'id') throw bad('Users can only be linked by their id');
    return `REFERENCES auth.users(id) ON DELETE ${onDelete.toUpperCase()}`;
  }
  if (!NAME_RE.test(r.table ?? '') || !NAME_RE.test(r.column ?? '')) throw bad('Choose the table and column to link to');
  return `REFERENCES public.${ident(r.table)}(${ident(r.column)}) ON DELETE ${onDelete.toUpperCase()}`;
}
const DELETE_RULES: Record<string, string> = { a: 'no action', r: 'restrict', c: 'cascade', n: 'set null', d: 'set default' };

async function foreignKeys(name: string, db: pg.Pool | pg.PoolClient = pool) {
  const { rows } = await db.query<{ name: string; column: string; ref_schema: string; ref_table: string; ref_column: string; del: string }>(
    `SELECT con.conname AS name, a.attname AS column, nr.nspname AS ref_schema, cr.relname AS ref_table,
            ar.attname AS ref_column, con.confdeltype AS del
     FROM pg_constraint con
     JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_class cr ON cr.oid = con.confrelid JOIN pg_namespace nr ON nr.oid = cr.relnamespace
     JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
     JOIN pg_attribute ar ON ar.attrelid = con.confrelid AND ar.attnum = con.confkey[1]
     WHERE con.contype = 'f' AND n.nspname = 'public' AND c.relname = $1 AND cardinality(con.conkey) = 1
     ORDER BY a.attnum`,
    [name],
  );
  return rows.map((r) => ({
    name: r.name,
    column: r.column,
    table: r.ref_schema === 'public' ? r.ref_table : `${r.ref_schema}.${r.ref_table}`,
    refColumn: r.ref_column,
    onDelete: DELETE_RULES[r.del] ?? 'no action',
  }));
}

async function applyTemplate(c: pg.PoolClient, table: string, template: Template, ownerColumn?: string): Promise<void> {
  const t = `public.${ident(table)}`;
  switch (template) {
    case 'owner_all': {
      const col = ownerColumn ?? 'user_id';
      const cols = await columnsOf(table, c);
      if (!cols.some((x) => x.name === col && x.type === 'uuid')) {
        throw bad(`"Owner only" needs a uuid column named "${col}" (holding the user id)`);
      }
      await c.query(
        `CREATE POLICY "Owners manage their own rows" ON ${t} FOR ALL TO authenticated
         USING (${ident(col)} = (SELECT auth.uid())) WITH CHECK (${ident(col)} = (SELECT auth.uid()))`,
      );
      break;
    }
    case 'authenticated_read':
      await c.query(`CREATE POLICY "Signed-in users can read" ON ${t} FOR SELECT TO authenticated USING (true)`);
      break;
    case 'authenticated_write':
      await c.query(
        `CREATE POLICY "Signed-in users can read and write" ON ${t} FOR ALL TO authenticated USING (true) WITH CHECK (true)`,
      );
      break;
    case 'require_mfa':
      // RESTRICTIVE: combined with AND — users who turned on 2-step must have passed it this session.
      await c.query(
        `CREATE POLICY "Require 2-step verification when enabled" ON ${t} AS RESTRICTIVE FOR ALL TO authenticated
         USING ((SELECT auth.mfa_satisfied())) WITH CHECK ((SELECT auth.mfa_satisfied()))`,
      );
      break;
    case 'public_read':
      await c.query(`GRANT SELECT ON ${t} TO anon`);
      await c.query(`CREATE POLICY "Anyone can read" ON ${t} FOR SELECT TO anon, authenticated USING (true)`);
      break;
  }
}

function toDbValue(v: unknown, type: string): unknown {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (type === 'jsonb' || type === 'json') return typeof v === 'string' ? v : JSON.stringify(v);
  // Lists: accept a JSON array (["a","b"]) as well as Postgres' own {a,b}.
  if (type.endsWith('[]') && typeof v === 'string' && v.trim().startsWith('[')) {
    try {
      const arr = JSON.parse(v) as unknown;
      if (Array.isArray(arr)) return type === 'jsonb[]' ? arr.map((x) => JSON.stringify(x)) : arr;
    } catch {
      /* let the database explain what's wrong */
    }
  }
  return v;
}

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

export const EXPORT_LIMIT = 100_000;

/** One CSV field: quoted when needed, JSON for objects, and formula-looking text defused with a leading '. */
export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let t = v instanceof Date ? v.toISOString() : typeof v === 'object' ? JSON.stringify(v) : String(v);
  if (/^[=+\-@\t\r]/.test(t) && !/^[+-]?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(t)) t = `'${t}`;
  return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t;
}

export async function tableRoutes(app: FastifyInstance): Promise<void> {
  // ---------------------------------------------------------------- list
  app.get('/api/tables', async () => {
    const { rows } = await pool.query(
      `SELECT c.relname AS name, c.relrowsecurity AS rls,
              EXISTS (SELECT 1 FROM pg_publication_tables p WHERE p.pubname = 'supabase_realtime'
                        AND p.schemaname = 'public' AND p.tablename = c.relname) AS realtime,
              GREATEST(c.reltuples, 0)::bigint AS estimate,
              (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname)::int AS policies
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind IN ('r','p')
       ORDER BY c.relname`,
    );
    return { tables: rows, types: Object.keys(COLUMN_TYPES), enums: [...(await enumNames())] };
  });

  // ---------------------------------------------------------------- create
  app.post('/api/tables', async (req) => {
    const b = (req.body ?? {}) as {
      name?: string;
      idType?: 'bigint' | 'uuid';
      withTimestamps?: boolean;
      withOwner?: boolean;
      columns?: ColumnSpec[];
      access?: Template | 'private';
      description?: string;
      realtime?: boolean;
    };
    const name = b.name ?? '';
    if (!NAME_RE.test(name)) throw bad('Table name: lowercase letters, numbers and _, starting with a letter');
    const parts: string[] = [];
    parts.push(
      b.idType === 'uuid'
        ? 'id uuid PRIMARY KEY DEFAULT gen_random_uuid()'
        : 'id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY',
    );
    if (b.withTimestamps !== false) parts.push('created_at timestamptz NOT NULL DEFAULT now()');
    if (b.withOwner) parts.push('user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE');
    const reserved = new Set(['id', 'created_at', ...(b.withOwner ? ['user_id'] : [])]);
    const enums = await enumNames();
    for (const col of b.columns ?? []) {
      if (reserved.has(col.name)) throw bad(`Column "${col.name}" is added automatically`);
      parts.push(columnSql(col, enums));
    }
    const access = b.access ?? 'private';
    if (access !== 'private' && !POLICY_TEMPLATES.includes(access)) throw bad('Unknown access option');
    const description = typeof b.description === 'string' ? b.description.trim().slice(0, 500) : '';

    await tx(async (c) => {
      await c.query(`CREATE TABLE public.${ident(name)} (\n  ${parts.join(',\n  ')}\n)`);
      await c.query(`ALTER TABLE public.${ident(name)} ENABLE ROW LEVEL SECURITY`);
      if (description) await c.query(`COMMENT ON TABLE public.${ident(name)} IS ${literal(description)}`);
      if (access !== 'private') await applyTemplate(c, name, access, 'user_id');
      if (b.realtime) await c.query(`ALTER PUBLICATION supabase_realtime ADD TABLE public.${ident(name)}`);
    });
    await logActivity(req, 'table_created', name);
    return { ok: true, name };
  });

  // ---------------------------------------------------------------- details
  app.get('/api/tables/:name', async (req) => {
    const name = tableName(req.params);
    await assertTable(name);
    const [columns, meta, policies, fks] = await Promise.all([
      columnsOf(name),
      pool.query<{ rls: boolean; realtime: boolean; has_pk: boolean; description: string | null }>(
        `SELECT c.relrowsecurity AS rls, obj_description(c.oid, 'pg_class') AS description,
                EXISTS (SELECT 1 FROM pg_publication_tables p WHERE p.pubname = 'supabase_realtime'
                          AND p.schemaname = 'public' AND p.tablename = c.relname) AS realtime,
                EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary) AS has_pk
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relname = $1`,
        [name],
      ),
      pool.query(
        `SELECT policyname AS name, cmd AS command, roles, qual AS using, with_check
         FROM pg_policies WHERE schemaname = 'public' AND tablename = $1 ORDER BY policyname`,
        [name],
      ),
      foreignKeys(name),
    ]);
    const m = meta.rows[0];
    return {
      name,
      columns,
      rls: m?.rls ?? false,
      realtime: m?.realtime ?? false,
      hasPrimaryKey: m?.has_pk ?? false,
      description: m?.description ?? '',
      foreignKeys: fks,
      policies: policies.rows,
    };
  });

  // Rows a linked column can point at (for the picker): the value, and something to recognise it by.
  app.get('/api/tables/:name/links/:column', async (req) => {
    const name = tableName(req.params);
    await assertTable(name);
    const column = (req.params as { column: string }).column;
    const link = (await foreignKeys(name)).find((f) => f.column === column);
    if (!link) throw notFound('This column has no link');
    const users = link.table === 'auth.users';
    if (!users && link.table.includes('.')) throw bad('Rows of this table can\'t be listed here');
    let label: string | null = users ? 'email' : null;
    if (!users) {
      const texts = (await columnsOf(link.table)).filter((c) => /^(text|character varying)/.test(c.type) && c.name !== link.refColumn).map((c) => c.name);
      label = ['name', 'title', 'full_name', 'email', 'label'].find((n) => texts.includes(n)) ?? texts[0] ?? null;
    }
    const q = String((req.query as { q?: string }).q ?? '').trim().slice(0, 200);
    const value = `t.${ident(link.refColumn)}::text`;
    const text = label ? `t.${ident(label)}::text` : 'NULL::text';
    const like = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    const { rows } = await pool.query<{ value: string; label: string | null }>(
      `SELECT ${value} AS value, left(${text}, 200) AS label FROM ${users ? 'auth.users' : `public.${ident(link.table)}`} t
        WHERE t.${ident(link.refColumn)} IS NOT NULL ${q ? `AND (${value} ILIKE $1 OR ${text} ILIKE $1)` : ''}
        ORDER BY ${users ? 't.created_at DESC' : `t.${ident(link.refColumn)}`} LIMIT 51`,
      q ? [like] : [],
    );
    return { table: link.table, rows: rows.slice(0, 50), more: rows.length > 50 };
  });

  // ---------------------------------------------------------------- edit (one transaction)
  // ops, applied in order: comment · add_column · drop_column · rename_column · set_required ·
  // set_type · set_default · set_unique · add_fk · drop_fk · rename_table (send it last).
  app.patch('/api/tables/:name', async (req) => {
    const name = tableName(req.params);
    await assertTable(name);
    const ops = ((req.body ?? {}) as { ops?: Record<string, unknown>[] }).ops;
    if (!Array.isArray(ops) || !ops.length) throw bad('Nothing to change');
    if (ops.length > 200) throw bad('Too many changes at once');
    let current = name;
    const notes: string[] = [];
    await tx(async (c) => {
      const enums = await enumNames(c);
      for (const op of ops) {
        const t = `public.${ident(current)}`;
        const cols = await columnsOf(current, c);
        const col = (n: unknown) => {
          const found = cols.find((x) => x.name === n);
          if (!found) throw bad(`Column "${String(n)}" not found`);
          return found;
        };
        switch (op.op) {
          case 'comment': {
            const text = String(op.text ?? '').trim().slice(0, 500);
            await c.query(`COMMENT ON TABLE ${t} IS ${text ? literal(text) : 'NULL'}`);
            break;
          }
          case 'add_column':
            await c.query(`ALTER TABLE ${t} ADD COLUMN ${columnSql((op.column ?? {}) as ColumnSpec, enums)}`);
            break;
          case 'drop_column': {
            const k = col(op.name);
            if (k.is_pk) throw bad(`"${k.name}" is the primary key and can't be deleted`);
            await c.query(`ALTER TABLE ${t} DROP COLUMN ${ident(k.name)}`);
            break;
          }
          case 'rename_column': {
            const k = col(op.from);
            if (!NAME_RE.test(String(op.to ?? ''))) throw bad(`Invalid column name "${String(op.to)}"`);
            if (op.to !== k.name) await c.query(`ALTER TABLE ${t} RENAME COLUMN ${ident(k.name)} TO ${ident(String(op.to))}`);
            break;
          }
          case 'set_type': {
            // Change a column's type. Existing values are converted (USING col::type); if any value
            // can't be converted the whole save is rolled back and nothing changes.
            const k = col(op.name);
            const type = typeSql(String(op.type), enums);
            if (!type) throw bad(`Unknown type "${String(op.type)}"`);
            if (k.type === type || k.type === String(op.type)) break;
            if (k.is_identity && !/^(smallint|integer|bigint)$/.test(type))
              throw bad(`"${k.name}" numbers itself, so it can only be a whole-number type`);
            const { rows: d } = await c.query<{ def: string | null }>(
              `SELECT pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attrdef d
               JOIN pg_attribute a ON a.attrelid = d.adrelid AND a.attnum = d.adnum
               WHERE d.adrelid = $1::regclass AND a.attname = $2`,
              [`public.${ident(current)}`, k.name],
            );
            const oldDefault = k.is_identity ? null : (d[0]?.def ?? null);
            if (enums.has(String(op.type))) {
              // A check like  status IN ('new','paid')  is the old way of the same list: the enum replaces it
              // when every value it allows is in the enum. Any other check on the column must go first.
              const { rows: checks } = await c.query<{ name: string; def: string }>(
                `SELECT con.conname AS name, pg_get_constraintdef(con.oid) AS def FROM pg_constraint con
                  JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attname = $2
                 WHERE con.conrelid = $1::regclass AND con.contype = 'c' AND con.conkey = ARRAY[a.attnum]::int2[]`,
                [`public.${ident(current)}`, k.name],
              );
              const { rows: ev } = await c.query<{ v: string }>(
                `SELECT e.enumlabel::text AS v FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
                  JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typname = $1`,
                [String(op.type)],
              );
              const inEnum = new Set(ev.map((x) => x.v));
              for (const ch of checks) {
                const list = /^CHECK \(\(\(?\w+\)?(::text)? = ANY \(\(?ARRAY\[(.*)\]\)?(::text\[\])?\)\)\)$/.exec(ch.def);
                const vals = list ? [...list[2]!.matchAll(/'((?:[^']|'')*)'(?:::[\w ]+)?/g)].map((m) => m[1]!.replace(/''/g, "'")) : null;
                if (!vals || !vals.every((v) => inEnum.has(v)))
                  throw bad(`"${k.name}" has a check rule (${ch.def}) that the list doesn't replace. Remove it first (SQL: ALTER TABLE ${current} DROP CONSTRAINT ${ch.name}).`);
                await c.query(`ALTER TABLE ${t} DROP CONSTRAINT ${ident(ch.name)}`);
                notes.push(`The check on "${k.name}" (${vals.join(', ')}) was replaced by the list ${String(op.type)}.`);
              }
            }
            if (oldDefault) await c.query(`ALTER TABLE ${t} ALTER COLUMN ${ident(k.name)} DROP DEFAULT`);
            await c.query('SAVEPOINT hse_type');
            try {
              await c.query(`ALTER TABLE ${t} ALTER COLUMN ${ident(k.name)} TYPE ${type} USING ${ident(k.name)}::${type}`);
            } catch (e) {
              await c.query('ROLLBACK TO SAVEPOINT hse_type');
              const pe = e as { code?: string; message?: string };
              if (pe.code === '0A000' || /policy|view|rule/.test(pe.message ?? ''))
                throw bad(`"${k.name}" is used by an access rule or view, so its type can't change here (${pe.message})`);
              throw bad(`Can't change "${k.name}" to ${String(op.type)}: ${pe.message ?? 'some values do not fit the new type'}. Nothing was changed.`);
            }
            if (oldDefault) {
              // Keep the default when it still fits the new type; otherwise drop it and say so.
              await c.query('SAVEPOINT hse_def');
              try {
                await c.query(`ALTER TABLE ${t} ALTER COLUMN ${ident(k.name)} SET DEFAULT ${oldDefault.replace(/::[\w\s]+(\[\])?$/, '')}`);
              } catch {
                await c.query('ROLLBACK TO SAVEPOINT hse_def');
                notes.push(`The default of "${k.name}" no longer fits its new type and was removed.`);
              }
            }
            break;
          }
          case 'set_required': {
            const k = col(op.name);
            await c.query(`ALTER TABLE ${t} ALTER COLUMN ${ident(k.name)} ${op.required ? 'SET' : 'DROP'} NOT NULL`);
            break;
          }
          case 'set_default': {
            const k = col(op.name);
            if (k.is_identity) throw bad(`"${k.name}" numbers itself automatically`);
            const d = (op.default ?? { kind: 'none' }) as ColumnSpec['default'] & object;
            let expr: string | null = null;
            if (d.kind === 'now') expr = 'now()';
            else if (d.kind === 'uuid') expr = 'gen_random_uuid()';
            else if (d.kind === 'auth_uid') expr = 'auth.uid()';
            else if (d.kind === 'value' && typeof d.value === 'string') expr = `${literal(d.value)}::${k.type}`;
            await c.query(`ALTER TABLE ${t} ALTER COLUMN ${ident(k.name)} ${expr ? `SET DEFAULT ${expr}` : 'DROP DEFAULT'}`);
            break;
          }
          case 'set_unique': {
            const k = col(op.name);
            if (op.unique && !k.unique) await c.query(`ALTER TABLE ${t} ADD UNIQUE (${ident(k.name)})`);
            if (!op.unique && k.unique) {
              const { rows } = await c.query<{ conname: string }>(
                `SELECT u.conname FROM pg_constraint u JOIN pg_attribute a ON a.attrelid = u.conrelid AND a.attnum = u.conkey[1]
                 WHERE u.conrelid = $1::regclass AND u.contype = 'u' AND cardinality(u.conkey) = 1 AND a.attname = $2`,
                [`public.${ident(current)}`, k.name],
              );
              for (const r of rows) await c.query(`ALTER TABLE ${t} DROP CONSTRAINT ${ident(r.conname)}`);
            }
            break;
          }
          case 'add_fk': {
            const k = col(op.column);
            await c.query(`ALTER TABLE ${t} ADD FOREIGN KEY (${ident(k.name)}) ${referenceSql((op.references ?? {}) as Reference)}`);
            break;
          }
          case 'drop_fk': {
            const fk = (await foreignKeys(current, c)).find((f) => f.name === op.name);
            if (!fk) throw bad('Link not found');
            await c.query(`ALTER TABLE ${t} DROP CONSTRAINT ${ident(fk.name)}`);
            break;
          }
          case 'rename_table': {
            const to = String(op.to ?? '');
            if (!NAME_RE.test(to)) throw bad('Table name: lowercase letters, numbers and _, starting with a letter');
            if (to !== current) {
              await c.query(`ALTER TABLE ${t} RENAME TO ${ident(to)}`);
              current = to;
            }
            break;
          }
          default:
            throw bad(`Unknown change "${String(op.op)}"`);
        }
      }
    });
    await logActivity(req, 'table_edited', current === name ? name : `${name} → ${current}`);
    return { ok: true, name: current, notes };
  });

  app.delete('/api/tables/:name', async (req) => {
    const name = tableName(req.params);
    const confirm = ((req.body ?? {}) as { confirm?: string }).confirm;
    if (confirm !== name) throw bad('Type the table name to confirm');
    await assertTable(name);
    await pool.query(`DROP TABLE public.${ident(name)}`);
    await logActivity(req, 'table_deleted', name);
    return { ok: true };
  });

  // ---------------------------------------------------------------- rows
  app.get('/api/tables/:name/rows', async (req) => {
    const name = tableName(req.params);
    await assertTable(name);
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const cols = await columnsOf(name);
    const page = Math.max(1, Number.parseInt(q.page ?? '1', 10) || 1);
    const perPage = Math.min(100, Math.max(1, Number.parseInt(q.perPage ?? '50', 10) || 50));
    const pk = cols.filter((c) => c.is_pk).map((c) => c.name);
    const orderBy = cols.some((c) => c.name === q.orderBy) ? q.orderBy! : (pk[0] ?? cols[0]?.name);
    const dir = q.dir === 'desc' ? 'DESC' : 'ASC';
    const order = orderBy ? `ORDER BY ${ident(orderBy)} ${dir}` : '';
    // Search: any value in the row contains the text (the row as text, case-insensitive).
    const search = (q.q ?? '').trim().slice(0, 200);
    const like = search ? `%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const where = like ? `WHERE t::text ILIKE $3` : '';
    const [data, count] = await Promise.all([
      pool.query(`SELECT t.* FROM public.${ident(name)} t ${where} ${order} LIMIT $1 OFFSET $2`, [
        perPage,
        (page - 1) * perPage,
        ...(like ? [like] : []),
      ]),
      pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM public.${ident(name)} t ${like ? 'WHERE t::text ILIKE $1' : ''}`, like ? [like] : []),
    ]);
    return { rows: data.rows, total: Number(count.rows[0]!.n), page, perPage, primaryKey: pk };
  });

  // CSV export of what the grid shows (same search and order), capped so a huge table can't exhaust memory.
  // Cells that a spreadsheet would run as a formula (= + - @ tab CR) get a leading ' (CSV/formula injection).
  app.get('/api/tables/:name/export', async (req, reply) => {
    const name = tableName(req.params);
    await assertTable(name);
    const q = (req.query ?? {}) as Record<string, string | undefined>;
    const cols = await columnsOf(name);
    const pk = cols.filter((c) => c.is_pk).map((c) => c.name);
    const orderBy = cols.some((c) => c.name === q.orderBy) ? q.orderBy! : (pk[0] ?? cols[0]?.name);
    const dir = q.dir === 'desc' ? 'DESC' : 'ASC';
    const order = orderBy ? `ORDER BY ${ident(orderBy)} ${dir}` : '';
    const search = (q.q ?? '').trim().slice(0, 200);
    const like = search ? `%${search.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null;
    const res = await pool.query(
      `SELECT t.* FROM public.${ident(name)} t ${like ? 'WHERE t::text ILIKE $2' : ''} ${order} LIMIT $1`,
      [EXPORT_LIMIT + 1, ...(like ? [like] : [])],
    );
    const truncated = res.rows.length > EXPORT_LIMIT;
    const rows = truncated ? res.rows.slice(0, EXPORT_LIMIT) : res.rows;
    const names = cols.map((c) => c.name);
    const lines = [names.map(csvCell).join(','), ...rows.map((r) => names.map((n) => csvCell(r[n])).join(','))];
    await logActivity(req, 'table_exported', `${name} (${rows.length} rows${truncated ? ', capped' : ''})`);
    const file = `${name.replace(/[^\w.-]+/g, '_')}-${new Date().toISOString().slice(0, 10)}.csv`;
    return reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', `attachment; filename="${file}"`)
      .header('x-export-truncated', truncated ? '1' : '0')
      .header('cache-control', 'no-store')
      .send('\ufeff' + lines.join('\r\n') + '\r\n');
  });

  app.post('/api/tables/:name/rows', async (req) => {
    const name = tableName(req.params);
    await assertTable(name);
    const values = ((req.body ?? {}) as { values?: Record<string, unknown> }).values ?? {};
    const cols = await columnsOf(name);
    const keys = Object.keys(values).filter((k) => values[k] !== undefined);
    for (const k of keys) if (!cols.some((c) => c.name === k)) throw bad(`Unknown column "${k}"`);
    const params = keys.map((k) => toDbValue(values[k], cols.find((c) => c.name === k)!.type));
    const sql = keys.length
      ? `INSERT INTO public.${ident(name)} (${keys.map(ident).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`
      : `INSERT INTO public.${ident(name)} DEFAULT VALUES RETURNING *`;
    const { rows } = await pool.query(sql, params);
    return { row: rows[0] };
  });

  async function pkWhere(name: string, pk: Record<string, unknown> | undefined, offset: number, known?: ColumnInfo[]) {
    const cols = known ?? (await columnsOf(name));
    const pkCols = cols.filter((c) => c.is_pk).map((c) => c.name);
    if (!pkCols.length) throw bad('This table has no primary key, so rows cannot be edited here — use the SQL editor');
    if (!pk || pkCols.some((k) => pk[k] === undefined)) throw bad('Missing primary key value');
    return {
      cols,
      where: pkCols.map((k, i) => `${ident(k)} = $${offset + i + 1}`).join(' AND '),
      params: pkCols.map((k) => pk[k]),
    };
  }

  app.patch('/api/tables/:name/rows', async (req) => {
    const name = tableName(req.params);
    await assertTable(name);
    const b = (req.body ?? {}) as { pk?: Record<string, unknown>; values?: Record<string, unknown> };
    const values = b.values ?? {};
    const keys = Object.keys(values).filter((k) => values[k] !== undefined);
    if (!keys.length) throw bad('Nothing to update');
    const { cols, where, params } = await pkWhere(name, b.pk, keys.length);
    for (const k of keys) if (!cols.some((c) => c.name === k)) throw bad(`Unknown column "${k}"`);
    const set = keys.map((k, i) => `${ident(k)} = $${i + 1}`).join(', ');
    const vals = keys.map((k) => toDbValue(values[k], cols.find((c) => c.name === k)!.type));
    const { rows } = await pool.query(`UPDATE public.${ident(name)} SET ${set} WHERE ${where} RETURNING *`, [
      ...vals,
      ...params,
    ]);
    if (!rows[0]) throw notFound('Row not found');
    return { row: rows[0] };
  });

  app.delete('/api/tables/:name/rows', async (req) => {
    const name = tableName(req.params);
    await assertTable(name);
    const b = (req.body ?? {}) as { pk?: Record<string, unknown> };
    const { where, params } = await pkWhere(name, b.pk, 0);
    const { rowCount } = await pool.query(`DELETE FROM public.${ident(name)} WHERE ${where}`, params);
    if (!rowCount) throw notFound('Row not found');
    return { ok: true };
  });

  // Several rows picked in the grid (one page at most): all of them change, or none.
  const MAX_PICKED = 100;
  async function eachPicked(req: FastifyRequest, sqlFor: (cols: ColumnInfo[], where: string) => string): Promise<{ name: string; count: number }> {
    const name = tableName(req.params);
    await assertTable(name);
    const pks = ((req.body ?? {}) as { pks?: unknown }).pks;
    if (!Array.isArray(pks) || !pks.length) throw bad('Pick at least one row');
    if (pks.length > MAX_PICKED) throw bad(`Pick at most ${MAX_PICKED} rows at a time`);
    const cols = await columnsOf(name);
    const picked = await Promise.all(pks.map((pk) => pkWhere(name, pk as Record<string, unknown>, 0, cols)));
    const sql = sqlFor(cols, picked[0]!.where);
    await tx(async (c) => {
      for (const { params } of picked) {
        const { rowCount } = await c.query(sql, params);
        if (!rowCount) throw notFound('A picked row is no longer there. Nothing was changed: refresh and pick again');
      }
    });
    return { name, count: picked.length };
  }

  app.post('/api/tables/:name/rows/delete', async (req) => {
    const table = ident(tableName(req.params));
    const { name, count } = await eachPicked(req, (_cols, where) => `DELETE FROM public.${table} WHERE ${where}`);
    await logActivity(req, 'rows_deleted', `${name} (${count})`);
    return { count };
  });

  // Copies get new automatic values (ids, numbers); every other column is copied as it is, inside the database.
  app.post('/api/tables/:name/rows/duplicate', async (req) => {
    const table = ident(tableName(req.params));
    const { name, count } = await eachPicked(req, (cols, where) => {
      const copied = cols.filter((c) => !c.is_identity && !c.is_generated && !((c.is_pk || c.unique) && c.default));
      if (cols.filter((c) => c.is_pk).every((c) => copied.includes(c)))
        throw bad("This table's primary key isn't filled in automatically. Duplicate one row at a time and type its new key");
      if (!copied.length) return `INSERT INTO public.${table} SELECT FROM public.${table} WHERE ${where}`;
      const list = copied.map((c) => ident(c.name)).join(', ');
      return `INSERT INTO public.${table} (${list}) SELECT ${list} FROM public.${table} WHERE ${where}`;
    });
    await logActivity(req, 'rows_duplicated', `${name} (${count})`);
    return { count };
  });

  // ---------------------------------------------------------------- columns
  app.post('/api/tables/:name/columns', async (req) => {
    const name = tableName(req.params);
    await assertTable(name);
    const col = (req.body ?? {}) as ColumnSpec;
    await pool.query(`ALTER TABLE public.${ident(name)} ADD COLUMN ${columnSql(col, await enumNames())}`);
    await logActivity(req, 'column_added', `${name}.${col.name}`);
    return { ok: true };
  });

  app.delete('/api/tables/:name/columns/:column', async (req) => {
    const name = tableName(req.params);
    const column = (req.params as { column?: string }).column ?? '';
    await assertTable(name);
    const cols = await columnsOf(name);
    if (!cols.some((c) => c.name === column)) throw notFound('Column not found');
    await pool.query(`ALTER TABLE public.${ident(name)} DROP COLUMN ${ident(column)}`);
    await logActivity(req, 'column_deleted', `${name}.${column}`);
    return { ok: true };
  });

  // ---------------------------------------------------------------- security
  app.post('/api/tables/:name/rls', async (req) => {
    const name = tableName(req.params);
    await assertTable(name);
    const enabled = ((req.body ?? {}) as { enabled?: boolean }).enabled === true;
    await pool.query(`ALTER TABLE public.${ident(name)} ${enabled ? 'ENABLE' : 'DISABLE'} ROW LEVEL SECURITY`);
    await logActivity(req, enabled ? 'rls_enabled' : 'rls_disabled', name);
    return { ok: true };
  });

  // Realtime: the same switch as Supabase (table in the "supabase_realtime" publication).
  // Changes are only sent to users the table's access rules let read the row.
  app.post('/api/tables/:name/realtime', async (req) => {
    const name = tableName(req.params);
    await assertTable(name);
    const enabled = ((req.body ?? {}) as { enabled?: boolean }).enabled === true;
    const { rows } = await pool.query<{ on: boolean; has_pk: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_publication_tables p WHERE p.pubname = 'supabase_realtime'
                        AND p.schemaname = 'public' AND p.tablename = $1) AS on,
              EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = ('public.' || quote_ident($1))::regclass
                        AND i.indisprimary) AS has_pk`,
      [name],
    );
    const cur = rows[0];
    if (enabled && !cur?.has_pk) throw bad('Realtime needs a primary key on the table (to check access rules row by row)');
    if (enabled !== cur?.on)
      await pool.query(`ALTER PUBLICATION supabase_realtime ${enabled ? 'ADD' : 'DROP'} TABLE public.${ident(name)}`);
    await logActivity(req, enabled ? 'realtime_enabled' : 'realtime_disabled', name);
    return { ok: true };
  });

  app.post('/api/tables/:name/policies', async (req) => {
    const name = tableName(req.params);
    await assertTable(name);
    const b = (req.body ?? {}) as { template?: Template; ownerColumn?: string };
    if (!b.template || !POLICY_TEMPLATES.includes(b.template)) throw bad('Choose a policy');
    await tx((c) => applyTemplate(c, name, b.template!, b.ownerColumn));
    await logActivity(req, 'policy_added', `${name}:${b.template}`);
    return { ok: true };
  });

  app.delete('/api/tables/:name/policies/:policy', async (req) => {
    const name = tableName(req.params);
    const policy = (req.params as { policy?: string }).policy ?? '';
    await assertTable(name);
    const { rows } = await pool.query('SELECT 1 FROM pg_policies WHERE schemaname = $1 AND tablename = $2 AND policyname = $3', [
      'public',
      name,
      policy,
    ]);
    if (!rows.length) throw notFound('Policy not found');
    await pool.query(`DROP POLICY ${ident(policy)} ON public.${ident(name)}`);
    await logActivity(req, 'policy_deleted', `${name}:${policy}`);
    return { ok: true };
  });
}
