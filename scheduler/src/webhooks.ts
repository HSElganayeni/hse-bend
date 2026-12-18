// Outgoing database webhooks: deliver queued row-change events, signed, with retries.
// Payload (Supabase-compatible): { type, table, schema, record, old_record }.
// Headers: X-HSE-Webhook-Id, X-HSE-Event-Id, X-HSE-Signature: t=<unix>,v1=<hex hmac-sha256(secret, "<t>.<body>")>
import { createHmac } from 'node:crypto';
import { config } from './config.js';
import { pool, projects } from './db.js';
import { call } from './http.js';

interface Due {
  id: string;
  webhook_id: string;
  payload: unknown;
  attempts: number;
  target: 'function' | 'url';
  function_name: string | null;
  url: string | null;
  method: string;
  headers: Record<string, string>;
  timeout_s: number;
  secret: string;
  name: string;
}

const BATCH = 10;
const busy = new Set<string>(); // per project environment

export function sign(secret: string, body: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
}

async function claim(): Promise<Due[]> {
  // Claim due events (skipping ones another worker holds); "delivering" ones older than
  // 5 minutes are from a crash and are picked up again.
  const { rows } = await pool.query<Due>(
    `WITH due AS (
       SELECT e.id FROM webhook_events e
       WHERE (e.status = 'pending' AND e.next_attempt_at <= now())
          OR (e.status = 'delivering' AND e.updated_at < now() - interval '5 minutes')
       ORDER BY e.next_attempt_at, e.id
       LIMIT ${BATCH}
       FOR UPDATE SKIP LOCKED)
     UPDATE webhook_events e SET status = 'delivering', updated_at = now()
     FROM due, webhooks w
     WHERE e.id = due.id AND w.id = e.webhook_id
     RETURNING e.id, e.webhook_id, e.payload, e.attempts, w.target, w.function_name, w.url, w.method, w.headers, w.timeout_s, w.secret, w.name`,
  );
  return rows;
}

async function deliver(ev: Due): Promise<void> {
  const body = JSON.stringify(ev.payload);
  const res = await call(
    ev.target === 'function' ? { kind: 'function', name: ev.function_name ?? '' } : { kind: 'url', url: ev.url ?? '' },
    {
      method: ev.method,
      headers: {
        ...ev.headers,
        'content-type': 'application/json',
        'x-hse-webhook-id': ev.webhook_id,
        'x-hse-event-id': String(ev.id),
        'x-hse-signature': sign(ev.secret, body),
      },
      body,
      timeoutS: ev.timeout_s,
    },
  );
  const attempts = ev.attempts + 1;
  if (res.ok) {
    await pool.query(
      `UPDATE webhook_events SET status = 'delivered', attempts = $2, last_status_code = $3, last_error = NULL, delivered_at = now(), updated_at = now() WHERE id = $1`,
      [ev.id, attempts, res.status],
    );
    return;
  }
  // Blocked addresses and 4xx answers (except 408/429) won't get better by retrying.
  const permanent = (res.error ?? '').startsWith('blocked') || (res.status !== null && res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429);
  const delay = config.retryDelays[attempts - 1];
  const failed = permanent || delay === undefined;
  await pool.query(
    `UPDATE webhook_events SET status = $2, attempts = $3, last_status_code = $4, last_error = $5,
       next_attempt_at = now() + make_interval(secs => $6), updated_at = now() WHERE id = $1`,
    [ev.id, failed ? 'failed' : 'pending', attempts, res.status, `${res.error ?? 'error'}${res.body ? ` · ${res.body.slice(0, 500)}` : ''}`.slice(0, 1000), delay ?? 0],
  );
}

/** Deliver everything that is due (called on NOTIFY and every few seconds). */
export async function pump(log: (m: string) => void): Promise<void> {
  const envId = projects.current().id;
  if (busy.has(envId)) return;
  busy.add(envId);
  try {
    for (;;) {
      const batch = await claim();
      if (!batch.length) break;
      // One webhook's events go out one after another, in the order they happened
      // (different webhooks still run in parallel).
      const byHook = new Map<string, Due[]>();
      for (const ev of [...batch].sort((a, b) => Number(a.id) - Number(b.id))) {
        const list = byHook.get(ev.webhook_id) ?? [];
        list.push(ev);
        byHook.set(ev.webhook_id, list);
      }
      await Promise.all(
        [...byHook.values()].map(async (list) => {
          for (const ev of list) await deliver(ev).catch((e) => log(`webhook ${ev.name} event ${ev.id}: ${e.message}`));
        }),
      );
    }
  } finally {
    busy.delete(envId);
  }
}

export async function prune(): Promise<void> {
  await pool.query(
    `DELETE FROM webhook_events WHERE status IN ('delivered', 'failed') AND created_at < now() - make_interval(days => $1)`,
    [config.keepEventsDays],
  );
}
