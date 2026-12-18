// HSE Scheduler — runs scheduled jobs and delivers outgoing database webhooks.
// No public port: the dashboard manages everything through the database.
import { createServer } from 'node:http';
import pg from 'pg';
import { config } from './config.js';
import { pool, projects } from './db.js';
import type { Env } from './projects.js';
import { jobStats, tick } from './jobs.js';
import { prune, pump } from './webhooks.js';

const log = (m: string) => console.log(JSON.stringify({ t: new Date().toISOString(), msg: m }));
let healthy = false;

// Instant delivery: the webhook trigger sends NOTIFY hse_webhooks (one listener per project environment).
const listeners = new Map<string, pg.Client>();
async function listen(env: Env): Promise<void> {
  const c = new pg.Client({ connectionString: env.dbUrl, application_name: 'hse-scheduler-listen' });
  listeners.set(env.id, c);
  c.on('error', () => {});
  c.on('end', () => {
    if (listeners.get(env.id) !== c) return; // removed
    setTimeout(() => void listen(env).catch(() => {}), 3000);
  });
  await c.connect();
  c.on('notification', () => void projects.run(env, () => pump(log)).catch((e) => log(`webhooks: ${e.message}`)));
  await c.query('LISTEN hse_webhooks');
}
async function syncListeners(): Promise<void> {
  const envs = await projects.all();
  for (const env of envs) if (!listeners.has(env.id)) await listen(env).catch((e) => log(`[${env.ref}] listen: ${e.message}`));
  for (const [id, c] of listeners)
    if (!envs.some((e) => e.id === id)) {
      listeners.delete(id);
      c.end().catch(() => {});
    }
}

async function beat(): Promise<void> {
  await pool.query(
    `INSERT INTO heartbeat (id, beat_at, info) VALUES (1, now(), $1)
     ON CONFLICT (id) DO UPDATE SET beat_at = now(), info = EXCLUDED.info`,
    [JSON.stringify(jobStats())],
  );
}

async function main(): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      await projects.defaultPool.query('SELECT 1');
      break;
    } catch (e) {
      if (i > 30) throw e;
      log('waiting for the database…');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  await syncListeners();
  healthy = true;
  log(`started${config.allowPrivate ? ' (WEBHOOKS_ALLOW_PRIVATE: private addresses allowed — development only)' : ''}`);

  // Every task runs once per project environment, inside it.
  const every = (ms: number, fn: () => Promise<void>, name: string) =>
    setInterval(() => void projects.forEach(fn, name), ms);
  every(1000, () => tick(log), 'jobs');
  every(5000, () => pump(log), 'webhooks'); // retries + anything a NOTIFY missed
  every(10_000, beat, 'heartbeat');
  every(3_600_000, prune, 'prune');
  setInterval(() => void syncListeners().catch(() => {}), 5000);
  await projects.forEach(beat, 'heartbeat');
  await projects.forEach(() => pump(log), 'webhooks');
}

createServer((req, res) => {
  res.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: healthy }));
}).listen(config.port, '127.0.0.1');

main().catch((e) => {
  log(`fatal: ${(e as Error).message}`);
  process.exit(1);
});
