import pg from 'pg';
import { config } from './config.js';
import { createProjects } from './projects.js';
import { migrate } from './migrate.js';

// Every project environment has its own database (docs/TECHNICAL.md); `pool` is the current one's.
export const projects = createProjects({
  databaseUrl: config.databaseUrl,
  masterSecret: config.jwtSecret,
  pool: { max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, statement_timeout: 10_000 },
  // auth's own tables, before an environment is first used
  prepare: (env) => migrate((m) => console.log(`[${env.ref}] ${m}`)),
});
export const pool = projects.pool;

export type Tx = pg.PoolClient;

/** Run fn inside a transaction; rolls back on any error. */
export async function tx<T>(fn: (c: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
