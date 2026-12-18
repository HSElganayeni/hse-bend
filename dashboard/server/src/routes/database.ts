// Database page: enums (fixed lists of values, e.g. order status) in schema "public".
// Columns can use them as their type (Table Editor), and the grid shows a dropdown.
import type { FastifyInstance } from 'fastify';
import { pool, ident, literal, NAME_RE } from '../db.js';
import { bad, notFound } from '../errors.js';
import { logActivity } from '../admin-auth.js';
import { COLUMN_TYPES } from './tables.js';

interface EnumRow {
  name: string;
  values: string[];
  used_by: { table: string; column: string }[];
}

/** An enum value: any text up to 63 bytes (Postgres' limit), no control characters. */
function cleanValue(v: unknown): string {
  if (typeof v !== 'string') throw bad('Each value must be text');
  const s = v.trim();
  if (!s) throw bad('Values can\'t be empty');
  if (/[\p{Cc}]/u.test(s)) throw bad('Values can\'t contain control characters');
  if (Buffer.byteLength(s) > 63) throw bad(`"${s}" is too long (63 bytes at most)`);
  return s;
}

export async function listEnums(): Promise<EnumRow[]> {
  const { rows } = await pool.query<EnumRow>(
    `SELECT t.typname AS name,
            array(SELECT e.enumlabel::text FROM pg_enum e WHERE e.enumtypid = t.oid ORDER BY e.enumsortorder) AS values,
            coalesce((SELECT json_agg(json_build_object('table', c.relname, 'column', a.attname) ORDER BY c.relname, a.attnum)
                        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace
                       WHERE a.atttypid IN (t.oid, t.typarray) AND a.attnum > 0 AND NOT a.attisdropped
                         AND c.relkind IN ('r', 'p', 'v', 'm') AND cn.nspname = 'public'), '[]') AS used_by
       FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND t.typtype = 'e'
      ORDER BY t.typname`,
  );
  return rows;
}

/** The enum names in public (for the Table Editor's type check). */
export async function enumNames(db: { query: typeof pool.query } = pool): Promise<Set<string>> {
  const { rows } = await db.query<{ name: string }>(
    `SELECT t.typname AS name FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public' AND t.typtype = 'e'`,
  );
  return new Set(rows.map((r) => r.name));
}

async function getEnum(name: string): Promise<EnumRow> {
  const e = (await listEnums()).find((x) => x.name === name);
  if (!e) throw notFound('Enum not found');
  return e;
}

const reload = () => pool.query(`NOTIFY pgrst, 'reload schema'`).catch(() => {});

export async function databaseRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/enums', async () => ({ enums: await listEnums() }));

  app.post('/api/enums', async (req) => {
    const b = (req.body ?? {}) as { name?: unknown; values?: unknown };
    const name = String(b.name ?? '');
    if (!NAME_RE.test(name)) throw bad('Name: lowercase letters, numbers and _ (e.g. order_status)');

    if (!Array.isArray(b.values) || !b.values.length) throw bad('Add at least one value');
    const values = b.values.map(cleanValue);
    if (new Set(values).size !== values.length) throw bad('Each value can be in the list only once');
    if (COLUMN_TYPES[name] || (await pool.query(`SELECT to_regtype($1) IS NOT NULL AS taken`, [name])).rows[0].taken)
      throw bad(`"${name}" is already a type (built-in, or one of your tables / lists): choose another name`);
    await pool.query(`CREATE TYPE public.${ident(name)} AS ENUM (${values.map(literal).join(', ')})`);
    await reload();
    await logActivity(req, 'enum_created', name);
    return { ok: true, enum: await getEnum(name) };
  });

  // One change at a time: rename the enum, add a value (at the end, or before / after one), rename a value.
  app.patch('/api/enums/:name', async (req) => {
    const name = (req.params as { name: string }).name;
    const e = await getEnum(name);
    const b = (req.body ?? {}) as { rename?: unknown; add?: unknown; before?: unknown; after?: unknown; renameValue?: { from?: unknown; to?: unknown } };
    const t = `public.${ident(name)}`;
    if (b.rename !== undefined) {
      const to = String(b.rename);
      if (!NAME_RE.test(to)) throw bad('Name: lowercase letters, numbers and _');
      if (to !== name && (COLUMN_TYPES[to] || (await pool.query(`SELECT to_regtype($1) IS NOT NULL AS taken`, [to])).rows[0].taken))
        throw bad(`"${to}" is already a type: choose another name`);
      if (to !== name) await pool.query(`ALTER TYPE ${t} RENAME TO ${ident(to)}`);
      await logActivity(req, 'enum_renamed', `${name} → ${to}`);
    } else if (b.add !== undefined) {
      const v = cleanValue(b.add);
      if (e.values.includes(v)) throw bad(`"${v}" is already in the list`);
      const at = b.before !== undefined ? { w: 'BEFORE', v: String(b.before) } : b.after !== undefined ? { w: 'AFTER', v: String(b.after) } : null;
      if (at && !e.values.includes(at.v)) throw bad(`"${at.v}" is not in the list`);
      await pool.query(`ALTER TYPE ${t} ADD VALUE ${literal(v)}${at ? ` ${at.w} ${literal(at.v)}` : ''}`);
      await logActivity(req, 'enum_value_added', `${name}: ${v}`);
    } else if (b.renameValue) {
      const from = String(b.renameValue.from ?? '');
      const to = cleanValue(b.renameValue.to);
      if (!e.values.includes(from)) throw bad(`"${from}" is not in the list`);
      if (from !== to) {
        if (e.values.includes(to)) throw bad(`"${to}" is already in the list`);
        // rows that hold the old value show the new one (it is the same value, renamed)
        await pool.query(`ALTER TYPE ${t} RENAME VALUE ${literal(from)} TO ${literal(to)}`);
      }
      await logActivity(req, 'enum_value_renamed', `${name}: ${from} → ${to}`);
    } else throw bad('Nothing to change');
    await reload();
    return { ok: true };
  });

  app.delete('/api/enums/:name', async (req) => {
    const name = (req.params as { name: string }).name;
    const e = await getEnum(name);
    if (e.used_by.length)
      throw bad(`Columns still use it: ${e.used_by.map((u) => `${u.table}.${u.column}`).join(', ')}. Change their type first.`);
    await pool.query(`DROP TYPE public.${ident(name)}`);
    await reload();
    await logActivity(req, 'enum_deleted', name);
    return { ok: true };
  });
}
