import { readdir, readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from './db.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'migrations');
const LOCK_ID = 727_002;

export async function migrate(log: (m: string) => void): Promise<void> {
  const c = await pool.connect();
  try {
    await c.query('SELECT pg_advisory_lock($1)', [LOCK_ID]);
    await c.query(`SET hse.capture = 'off'`); // the dashboard's own tables are not project changes (Changes page)
    await c.query('CREATE SCHEMA IF NOT EXISTS hse_dashboard');
    await c.query(`CREATE TABLE IF NOT EXISTS hse_dashboard.schema_migrations (
      version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await c.query<{ version: string }>('SELECT version FROM hse_dashboard.schema_migrations');
    const done = new Set(rows.map((r) => r.version));
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      await c.query('BEGIN');
      try {
        await c.query(await readFile(join(dir, f), 'utf8'));
        await c.query('INSERT INTO hse_dashboard.schema_migrations (version) VALUES ($1)', [f]);
        await c.query('COMMIT');
        log(`migration applied: ${f}`);
      } catch (e) {
        await c.query('ROLLBACK');
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
    }
  } finally {
    await c.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => {});
    await c.query('RESET hse.capture').catch(() => {});
    c.release();
  }
}
