import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { JWTPayload } from 'jose';
import { config } from './config.js';
import { createProjects } from './projects.js';

// Every project environment has its own database (docs/TECHNICAL.md); `pool` is the current one's.
export const projects = createProjects({
  databaseUrl: config.databaseUrl,
  masterSecret: config.jwtSecret,
  pool: { max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, statement_timeout: 15_000, application_name: 'hse-storage' },
  // storage's own tables, before an environment is first used
  prepare: (env) => migrate((m) => console.log(`[${env.ref}] ${m}`)),
});
export const pool = projects.pool;

export type Client = pg.PoolClient;

export async function tx<T>(fn: (c: Client) => Promise<T>): Promise<T> {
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

const ROLES = new Set(['anon', 'authenticated', 'service_role']);

/**
 * Runs fn as the caller's database role with their JWT claims — exactly like PostgREST —
 * so the RLS policies on storage.objects decide what they may do.
 */
export async function asCaller<T>(claims: JWTPayload, fn: (c: Client) => Promise<T>): Promise<T> {
  const role = String(claims.role ?? '');
  if (!ROLES.has(role)) throw Object.assign(new Error('Invalid role'), { statusCode: 403 });
  return tx(async (c) => {
    await c.query("SELECT set_config('request.jwt.claims', $1, true), set_config('role', $2, true)", [
      JSON.stringify(claims),
      role,
    ]);
    await c.query('SELECT auth.check_request()'); // rejects logged-out / banned sessions
    return fn(c);
  });
}

const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function migrate(log: (m: string) => void): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock(727003)');
    await c.query(`CREATE TABLE IF NOT EXISTS storage.schema_migrations (
      version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await c.query<{ version: string }>('SELECT version FROM storage.schema_migrations');
    const done = new Set(rows.map((r) => r.version));
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      await c.query('BEGIN');
      try {
        await c.query(await readFile(join(dir, f), 'utf8'));
        await c.query('INSERT INTO storage.schema_migrations (version) VALUES ($1)', [f]);
        await c.query('COMMIT');
        log(`migration applied: ${f}`);
      } catch (e) {
        await c.query('ROLLBACK');
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await c.query('SELECT pg_advisory_unlock(727003)').catch(() => {});
    c.release();
  }
}
