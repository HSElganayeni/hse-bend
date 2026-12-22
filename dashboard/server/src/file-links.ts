// Public file links kept in the app's own rows: after an import they still point at the server the
// project came from. Used by both imports (transfer.ts, supabase-import.ts).
import type pg from 'pg';
import { config } from './config.js';
import { ident } from './db.js';

export const PUBLIC_FILES = '/storage/v1/object/public/';
export const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface LinkSwitch {
  /** the columns that were looked at */
  columns: { s: string; t: string; c: string }[];
  changed: { column: string; rows: number }[];
  failed: { column: string; error: string }[];
}

/** Every link that starts with `from` (a regular expression, up to PUBLIC_FILES) → the same file in project `ref` here. */
export async function switchFileLinks(to: pg.Client, schemas: string[], from: string, ref: string): Promise<LinkSwitch> {
  const here = `${config.apiBaseUrl}/p/${ref}${PUBLIC_FILES}`;
  const { rows: columns } = await to.query<{ s: string; t: string; c: string; type: string }>(
    `SELECT n.nspname AS s, c.relname AS t, a.attname AS c, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
        AND a.atttypid = ANY ('{text,varchar,json,jsonb,text[],varchar[],jsonb[]}'::regtype[]) ORDER BY 1, 2, a.attnum`,
    [schemas],
  );
  const out: LinkSwitch = { columns, changed: [], failed: [] };
  // the app's own triggers (updated_at, notifications) are not for this change
  await to.query(`SET session_replication_role = 'replica'`);
  try {
    for (const { s, t, c, type } of columns) {
      const col = ident(c);
      const column = `${s}.${t}.${c}`;
      try {
        const r = await to.query(`UPDATE ${ident(s)}.${ident(t)} SET ${col} = regexp_replace(${col}::text, $1, $2, 'g')::${type} WHERE ${col}::text ~ $1`, [from + reEscape(PUBLIC_FILES), here]);
        if (r.rowCount) out.changed.push({ column, rows: r.rowCount });
      } catch (e) {
        out.failed.push({ column, error: (e as Error).message });
      }
    }
  } finally {
    await to.query(`SET session_replication_role = 'origin'`);
  }
  return out;
}
