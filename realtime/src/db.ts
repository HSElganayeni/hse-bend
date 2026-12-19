import pg from 'pg';
import { config } from './config.js';
import { createProjects } from './projects.js';
import type { Auth } from './jwt.js';

// Every project environment has its own database (docs/TECHNICAL.md); `pool` is the current one's.
export const projects = createProjects({
  databaseUrl: config.databaseUrl,
  masterSecret: config.jwtSecret,
  pool: { max: config.dbPool, idleTimeoutMillis: 30_000, application_name: 'hse-realtime' },
});
export const pool = projects.pool;

/**
 * Runs `fn` inside a transaction as the subscriber (their role + JWT claims, session checked
 * like the REST API does). Always rolled back: nothing a check does is ever kept.
 * `before` runs first as the service itself (e.g. to create a test row).
 */
export async function asUser<T>(
  auth: Auth,
  fn: (c: pg.PoolClient) => Promise<T>,
  opts: { topic?: string; before?: (c: pg.PoolClient) => Promise<void> } = {},
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL statement_timeout = '5s'`);
    if (opts.before) await opts.before(c);
    await c.query(
      `SELECT set_config('role', $1, true), set_config('request.jwt.claims', $2, true),
              set_config('realtime.topic', $3, true)`,
      [auth.role, auth.claimsJson, opts.topic ?? ''],
    );
    await c.query('SELECT auth.check_request()');
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
  }
}

export interface TableInfo {
  schema: string;
  table: string;
  columns: { name: string; type: string }[];
  pk: string[];
  rls: boolean;
  replicaFull: boolean;
}

const tableCache = new Map<string, { at: number; info: TableInfo | null }>(); // by environment + table

/** Column list, primary key and RLS flag of a table (cached 10 s). */
export async function tableInfo(relid: number): Promise<TableInfo | null> {
  const ck = `${projects.current().id}:${relid}`;
  const hit = tableCache.get(ck);
  if (hit && Date.now() - hit.at < 10_000) return hit.info;
  const r = await pool.query(
    `SELECT n.nspname AS schema, c.relname AS table, c.relrowsecurity AS rls, c.relreplident = 'f' AS replica_full,
            (SELECT coalesce(json_agg(json_build_object('name', a.attname, 'type', t.typname) ORDER BY a.attnum), '[]')
               FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
              WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
            (SELECT coalesce(json_agg(a.attname ORDER BY a.attnum), '[]')
               FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey)
              WHERE i.indrelid = c.oid AND i.indisprimary) AS pk
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.oid = $1`,
    [relid],
  );
  const row = r.rows[0];
  const info: TableInfo | null = row
    ? { schema: row.schema, table: row.table, columns: row.columns, pk: row.pk, rls: row.rls, replicaFull: row.replica_full }
    : null;
  tableCache.set(ck, { at: Date.now(), info });
  if (tableCache.size > 2000) tableCache.clear();
  return info;
}

export const ident = (s: string) => '"' + s.replace(/"/g, '""') + '"';
