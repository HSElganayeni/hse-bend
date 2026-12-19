import { envApiKey } from './envkeys.js';
import { createProjects } from './projects.js';
import { config } from './config.js';

// Connects as hse_scheduler (minimal rights; SQL jobs switch to service_role).
// Every project environment has its own database (docs/TECHNICAL.md); `pool` is the current one's.
export const projects = createProjects({
  databaseUrl: config.databaseUrl,
  masterSecret: config.jwtSecret,
  pool: { max: 8, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000, application_name: 'hse-scheduler' },
});
export const pool = projects.pool;

/** The current environment's service key (calls its functions through the gateway). */
export function serviceKey(): string {
  const env = projects.current();
  return env.isDefault ? config.serviceKey : envApiKey(config.jwtSecret, env, 'service_role');
}
