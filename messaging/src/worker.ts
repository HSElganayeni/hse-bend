// Sends queued deliveries: claims due rows, calls the provider, records the result, retries later.
import pg from 'pg';
import { config } from './config.js';
import { pool, projects } from './db.js';
import type { Env } from './projects.js';
import { getSettings } from './settings.js';
import { sendApns } from './providers/apns.js';
import { sendFcm } from './providers/fcm.js';
import { sendWhatsapp } from './providers/whatsapp.js';
import { sendEmail } from './providers/email.js';
import type { Result } from './providers/http.js';

interface Due {
  id: string;
  message_id: string;
  device_id: string | null;
  address: string;
  platform: string | null;
  attempts: number;
  channel: 'push' | 'whatsapp' | 'email';
  content: any;
}

export let lastTickAt = 0;

async function deliver(d: Due): Promise<Result> {
  const s = await getSettings();
  if (d.channel === 'push') {
    const c = d.content;
    // Minimal: Apple/Google only see a generic text; the app fetches the real one with the id.
    const msg = s.minimal.on
      ? { title: s.minimal.title, body: s.minimal.body, data: { hse_message_id: d.message_id } }
      : { title: c.title ?? '', body: c.body ?? '', data: { ...(c.data ?? {}), hse_message_id: d.message_id } };
    return d.platform === 'ios' ? sendApns(s, d.address, msg) : sendFcm(s, d.address, msg);
  }
  if (d.channel === 'whatsapp') return sendWhatsapp(s, d.address, d.content);
  return sendEmail(d.address, d.content);
}

async function record(d: Due, r: Result) {
  if (r.kind === 'sent') {
    await pool.query(`UPDATE messaging.deliveries SET status = 'sent', sent_at = now(), error = NULL, provider_id = $2 WHERE id = $1`, [
      d.id,
      r.providerId ?? null,
    ]);
    if (d.device_id) await pool.query('UPDATE messaging.devices SET last_error = NULL WHERE id = $1', [d.device_id]);
    return;
  }
  const finalTry = d.attempts >= config.maxAttempts;
  if (r.kind === 'retry' && !finalTry) {
    const delay = config.retryDelays[Math.min(d.attempts - 1, config.retryDelays.length - 1)]!;
    await pool.query(
      `UPDATE messaging.deliveries SET status = 'queued', error = $2, next_attempt_at = now() + make_interval(secs => $3) WHERE id = $1`,
      [d.id, r.error, delay],
    );
    return;
  }
  await pool.query(`UPDATE messaging.deliveries SET status = 'failed', error = $2 WHERE id = $1`, [d.id, r.error]);
  if (d.device_id && r.kind === 'failed' && r.deadToken)
    await pool.query('UPDATE messaging.devices SET disabled_at = now(), last_error = $2 WHERE id = $1', [d.device_id, r.error]);
}

export async function finish(ids: string[]) {
  // A message is done when none of its deliveries is waiting any more.
  await pool.query(
    `UPDATE messaging.messages m SET
       status = CASE WHEN s.sent = s.total THEN 'sent' WHEN s.sent = 0 THEN 'failed' ELSE 'partial' END,
       finished_at = now()
     FROM (SELECT message_id, count(*) AS total, count(*) FILTER (WHERE status = 'sent') AS sent,
                  count(*) FILTER (WHERE status IN ('queued', 'sending')) AS open
             FROM messaging.deliveries WHERE message_id = ANY ($1::uuid[]) GROUP BY message_id) s
     WHERE m.id = s.message_id AND s.open = 0`,
    [ids],
  );
}

export async function tick() {
  const envId = projects.current().id;
  const st = state(envId);
  if (st.running) {
    st.again = true;
    return;
  }
  st.running = true;
  try {
    do {
      st.again = false;
      lastTickAt = Date.now();
      const { rows } = await pool.query<Due>(
        `UPDATE messaging.deliveries d SET status = 'sending', attempts = d.attempts + 1
           FROM messaging.messages m
          WHERE m.id = d.message_id AND d.id IN (
                SELECT id FROM messaging.deliveries
                 WHERE status = 'queued' AND next_attempt_at <= now()
                 ORDER BY next_attempt_at, id LIMIT 50 FOR UPDATE SKIP LOCKED)
        RETURNING d.id, d.message_id, d.device_id, d.address, d.platform, d.attempts, m.channel, m.content`,
      );
      if (!rows.length) break;
      let i = 0;
      const work = async () => {
        while (i < rows.length) {
          const d = rows[i++]!;
          let r: Result;
          try {
            r = await deliver(d);
          } catch (e) {
            r = { kind: 'retry', error: `internal: ${(e as Error).message}`.slice(0, 300) };
          }
          await record(d, r).catch((e) => console.error('record failed:', e.message));
        }
      };
      await Promise.all(Array.from({ length: Math.min(config.concurrency, rows.length) }, work));
      await finish([...new Set(rows.map((r) => r.message_id))]);
      if (rows.length === 50) st.again = true;
    } while (st.again);
  } catch (e) {
    console.error('messaging tick failed:', (e as Error).message);
  } finally {
    st.running = false;
  }
}

// One queue, listener and pruning per project environment (docs/TECHNICAL.md).
const states = new Map<string, { running: boolean; again: boolean; client: pg.Client | null; started: boolean }>();
const state = (id: string) => {
  let st = states.get(id);
  if (!st) states.set(id, (st = { running: false, again: false, client: null, started: false }));
  return st;
};

const prune = () =>
  pool.query(`DELETE FROM messaging.messages WHERE created_at < now() - make_interval(days => $1)`, [config.keepDays]).then(() => {});

async function startEnvs() {
  const envs = await projects.all();
  for (const env of envs) {
    const st = state(env.id);
    if (st.started) continue;
    st.started = true;
    // Deliveries stuck in "sending" after a crash go back to the queue.
    await projects
      .run(env, () => pool.query(`UPDATE messaging.deliveries SET status = 'queued' WHERE status = 'sending'`))
      .catch(() => {});
    listen(env, st);
  }
  for (const [id, st] of states)
    if (!envs.some((e) => e.id === id)) {
      st.client?.end().catch(() => {});
      st.client = null;
      states.delete(id);
    }
}

export function startWorker() {
  void startEnvs()
    .catch((e) => console.error('messaging start failed:', e.message))
    .then(() => projects.forEach(() => tick(), 'messaging'));
  setInterval(() => void startEnvs().catch(() => {}), 5000).unref();
  setInterval(() => void projects.forEach(() => tick(), 'messaging'), 2000).unref();
  // Keep 30 days of history.
  void projects.forEach(prune, 'pruning');
  setInterval(() => void projects.forEach(prune, 'pruning'), 6 * 3600_000).unref();
}

function listen(env: Env, st: { client: pg.Client | null }) {
  if (!states.has(env.id)) return;
  const c = new pg.Client({ connectionString: env.dbUrl, application_name: 'hse-messaging-listen' });
  st.client = c;
  const retry = () => {
    c.removeAllListeners();
    c.end().catch(() => {});
    setTimeout(() => listen(env, st), 2000);
  };
  c.on('error', retry);
  c.on('notification', () => void projects.run(env, () => tick()));
  c.connect()
    .then(() => c.query('LISTEN hse_messaging'))
    .catch(retry);
}
