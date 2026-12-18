// Scheduled jobs: cron schedules (5 fields, with time zone), "Run now", no overlapping runs.
import { CronExpressionParser } from 'cron-parser';
import { config } from './config.js';
import { pool, projects } from './db.js';
import { call } from './http.js';

interface Job {
  id: string;
  name: string;
  schedule: string;
  timezone: string;
  action: 'sql' | 'function' | 'url';
  sql: string | null;
  function_name: string | null;
  method: string;
  url: string | null;
  headers: Record<string, string>;
  body: string | null;
  timeout_s: number;
  enabled: boolean;
  next_run_at: Date | null;
  run_requested_at: Date | null;
}

export function nextRun(schedule: string, timezone: string, from = new Date()): Date | null {
  try {
    if (schedule.trim().split(/\s+/).length !== 5) return null;
    return CronExpressionParser.parse(schedule, { tz: timezone, currentDate: from }).next().toDate();
  } catch {
    return null;
  }
}

const running = new Set<string>();
const MAX_PARALLEL = 4;

async function run(job: Job, trigger: 'schedule' | 'manual'): Promise<void> {
  if (running.has(job.id) || running.size >= MAX_PARALLEL) {
    await pool.query(
      `INSERT INTO job_runs (job_id, trigger, status, message, finished_at, duration_ms) VALUES ($1, $2, 'skipped', $3, now(), 0)`,
      [job.id, trigger, running.has(job.id) ? 'Previous run still going' : 'Too many jobs running at once'],
    );
    return;
  }
  running.add(job.id);
  const started = Date.now();
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO job_runs (job_id, trigger, status) VALUES ($1, $2, 'running') RETURNING id`,
    [job.id, trigger],
  );
  const runId = rows[0]!.id;
  let status: 'ok' | 'error' = 'ok';
  let message = '';
  try {
    if (job.action === 'sql') {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SET LOCAL ROLE service_role'); // never the database owner
        await c.query(`SET LOCAL statement_timeout = ${job.timeout_s * 1000}`);
        await c.query('SET LOCAL search_path = public, extensions');
        const r = await c.query(job.sql ?? '');
        await c.query('COMMIT');
        const results = Array.isArray(r) ? r : [r];
        message = results.map((x) => `${x.command ?? 'OK'}${x.rowCount !== null ? ` ${x.rowCount}` : ''}`).join(' · ');
      } catch (e) {
        await c.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        c.release();
      }
    } else {
      const res = await call(
        job.action === 'function' ? { kind: 'function', name: job.function_name ?? '' } : { kind: 'url', url: job.url ?? '' },
        { method: job.method, headers: job.headers, body: job.body, timeoutS: job.timeout_s },
      );
      message = `${res.status ?? '—'} · ${res.ms} ms${res.body ? ` · ${res.body.slice(0, 1000)}` : ''}`;
      if (!res.ok) {
        status = 'error';
        message = `${res.error}${res.body ? ` · ${res.body.slice(0, 1000)}` : ''}`;
      }
    }
  } catch (e) {
    status = 'error';
    message = (e as Error).message;
  } finally {
    running.delete(job.id);
  }
  await pool.query(
    `UPDATE job_runs SET status = $2, message = $3, finished_at = now(), duration_ms = $4 WHERE id = $1`,
    [runId, status, message.slice(0, 4000), Date.now() - started],
  );
  await pool.query('UPDATE jobs SET last_run_at = now(), last_status = $2 WHERE id = $1', [job.id, status]);
  // keep the history short
  await pool.query(
    `DELETE FROM job_runs WHERE job_id = $1 AND id NOT IN (SELECT id FROM job_runs WHERE job_id = $1 ORDER BY started_at DESC LIMIT $2)`,
    [job.id, config.keepRunsPerJob],
  );
}

const ticking = new Set<string>(); // per project environment

/** Called every second: start due and requested jobs, keep next_run_at up to date. */
export async function tick(log: (m: string) => void): Promise<void> {
  const id = projects.current().id;
  if (ticking.has(id)) return;
  ticking.add(id);
  try {
    await doTick(log);
  } finally {
    ticking.delete(id);
  }
}

async function doTick(log: (m: string) => void): Promise<void> {
  const { rows: jobs } = await pool.query<Job>('SELECT * FROM jobs');
  const now = new Date();
  for (const job of jobs) {
    if (job.run_requested_at) {
      // claimed atomically: only one tick can clear the request
      const r = await pool.query('UPDATE jobs SET run_requested_at = NULL WHERE id = $1 AND run_requested_at IS NOT NULL', [job.id]);
      if (r.rowCount) void run(job, 'manual').catch((e) => log(`job ${job.name}: ${e.message}`));
    }
    if (!job.enabled) {
      if (job.next_run_at) await pool.query('UPDATE jobs SET next_run_at = NULL WHERE id = $1', [job.id]);
      continue;
    }
    if (!job.next_run_at) {
      // new or changed job (the dashboard clears next_run_at on save)
      await pool.query('UPDATE jobs SET next_run_at = $2 WHERE id = $1', [job.id, nextRun(job.schedule, job.timezone, now)]);
      continue;
    }
    if (job.next_run_at <= now) {
      // Claimed atomically (moves next_run_at on). Runs missed while the scheduler was
      // stopped are not caught up, like cron.
      // (compared in the database: JS dates have only millisecond precision)
      const r = await pool.query('UPDATE jobs SET next_run_at = $2 WHERE id = $1 AND next_run_at <= now()', [
        job.id, nextRun(job.schedule, job.timezone, now),
      ]);
      if (r.rowCount && now.getTime() - job.next_run_at.getTime() < 60_000) {
        void run(job, 'schedule').catch((e) => log(`job ${job.name}: ${e.message}`));
      }
    }
  }
}

export const jobStats = () => ({ running: running.size });
