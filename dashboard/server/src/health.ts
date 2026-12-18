// Is each part of the stack answering? Used by the Overview lamps and by the alerts.
import { config } from './config.js';
import { controlPool as pool } from './db.js'; // server-wide health

async function ping(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2_000) });
    return r.ok;
  } catch {
    return false;
  }
}

export const SERVICE_NAMES: Record<string, string> = {
  database: 'Database',
  auth: 'Auth',
  rest: 'Data API',
  storage: 'Storage',
  cache: 'Cache (Valkey)',
  gateway: 'Gateway',
  functions: 'Functions',
  scheduler: 'Jobs & webhooks',
  realtime: 'Realtime',
  messaging: 'Messaging',
};

export async function serviceStatus() {
  const authHealth = fetch(`${config.authUrl}/health`, { signal: AbortSignal.timeout(2_000) })
    .then((r) => (r.ok ? (r.json() as Promise<{ cache?: string }>) : null))
    .catch(() => null);
  const realtimeInfo = fetch(`${config.realtimeUrl}/health`, { signal: AbortSignal.timeout(2_000) })
    .then((r) => (r.ok ? (r.json() as Promise<{ connections?: number }>) : null))
    .catch(() => null);
  const [database, authInfo, rest, storage, gateway, functions, scheduler, rt, messaging] = await Promise.all([
    pool.query('SELECT 1').then(() => true).catch(() => false),
    authHealth,
    ping(`${config.restAdminUrl}/ready`),
    ping(`${config.storageUrl}/health`),
    ping(`${config.gatewayUrl}/health`),
    ping(`${config.gatewayUrl}/functions/v1/_health`),
    pool
      .query<{ ok: boolean }>(`SELECT beat_at > now() - interval '40 seconds' AS ok FROM hse_scheduler.heartbeat WHERE id = 1`)
      .then((r) => r.rows[0]?.ok === true)
      .catch(() => false),
    realtimeInfo,
    ping(`${config.messagingUrl}/health`),
  ]);
  return {
    services: {
      database,
      auth: !!authInfo,
      rest,
      storage,
      cache: authInfo?.cache === 'ok',
      gateway,
      functions,
      scheduler,
      realtime: !!rt,
      messaging,
    } as Record<string, boolean>,
    realtimeConnections: rt?.connections ?? null,
  };
}
