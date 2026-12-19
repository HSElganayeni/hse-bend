import { createProjects } from './projects.js';
import { config } from './config.js';

// Every project environment has its own database (docs/TECHNICAL.md); `pool` is the current one's.
// (No JWT_SECRET here: server code is recognised by the hash of its service key in messaging.settings.)
export const projects = createProjects({
  databaseUrl: config.databaseUrl,
  pool: { max: 8, application_name: 'hse-messaging' },
});
export const pool = projects.pool;

/** Header that sends a call to HSE Auth to the current project environment. */
export function envHeader(): Record<string, string> {
  const env = projects.current();
  return env.isDefault ? {} : { 'x-hse-project': env.ref };
}
