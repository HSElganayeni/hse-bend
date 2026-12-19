import { config, setEnvSource } from './config.js';
import { createProjects } from './projects.js';

// The dashboard is the stack's admin tool, so it connects as the database owner.
// It is only reachable from 127.0.0.1 and every route requires an admin session.
//
// Project environments (docs/TECHNICAL.md): `pool` is the database of the environment picked in
// the dashboard (X-HSE-Project header from the browser); `controlPool` is the install's own
// database, which holds what belongs to the whole server: admins, sessions, activity, alerts,
// the project list.
export const projects = createProjects({
  databaseUrl: config.databaseUrl,
  masterSecret: config.jwtSecret,
  pool: { max: 5, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, statement_timeout: 30_000, application_name: 'hse-dashboard' },
});
export const pool = projects.pool;
export const controlPool = projects.defaultPool;
setEnvSource(() => projects.maybe());

/** Header that sends a call to a service to the current project environment. */
export function envHeader(): Record<string, string> {
  const env = projects.maybe();
  return env && !env.isDefault ? { 'x-hse-project': env.ref } : {};
}

/** Safely quote an SQL identifier (table / column / policy name). */
export function ident(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** Safely quote an SQL string literal (only for DDL, where parameters aren't allowed). */
export function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Names we allow for new tables / columns: letters, digits, underscore; must start with a letter. */
export const NAME_RE = /^[a-z][a-z0-9_]{0,62}$/;
