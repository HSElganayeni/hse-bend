// HSE Messaging HTTP API (behind the gateway at /messaging/v1):
//   apps (user token):  POST/DELETE /devices · GET /messages/:id (minimal push: the real text)
//   server code (service key only): POST /push · /email · /whatsapp
//   Meta (no key; signed with the app secret): GET/POST /whatsapp/webhook (delivery status)
import http from 'node:http';
import { config } from './config.js';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { envHeader, pool, projects } from './db.js';
import { PROJECT_HEADER } from './projects.js';
import { call } from './providers/http.js';
import { finish, lastTickAt, startWorker, tick } from './worker.js';
import { getSettings } from './settings.js';

const BASE = '/messaging/v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > 600 * 1024) throw new HttpError(413, 'Body too large');
    chunks.push(c);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error();
    return v;
  } catch {
    throw new HttpError(400, 'Body must be a JSON object');
  }
}

const tokenOf = (req: http.IncomingMessage) => {
  const h = req.headers.authorization;
  if (typeof h === 'string' && /^Bearer\s+/i.test(h)) return h.replace(/^Bearer\s+/i, '');
  return typeof req.headers.apikey === 'string' ? req.headers.apikey : '';
};

// The dashboard writes sha256(service key) at start; this service never holds the key itself.
// (one per project environment: each has its own service key)
const keyHashes = new Map<string, { at: number; v: Buffer | null }>();
async function isServiceKey(token: string): Promise<boolean> {
  const envId = projects.current().id;
  let keyHash = keyHashes.get(envId) ?? { at: 0, v: null };
  if (Date.now() - keyHash.at > 30_000) {
    const r = await pool.query('SELECT service_key_sha256 FROM messaging.settings LIMIT 1').catch(() => ({ rows: [] as any[] }));
    const hex = r.rows[0]?.service_key_sha256;
    keyHash = { at: Date.now(), v: typeof hex === 'string' && /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null };
    keyHashes.set(envId, keyHash);
  }
  if (!keyHash.v || !token) return false;
  return timingSafeEqual(createHash('sha256').update(token).digest(), keyHash.v);
}

/** A signed-in user, checked by HSE Auth (token, session still active, not banned). */
async function userId(req: http.IncomingMessage, token: string): Promise<string | null> {
  const apikey = typeof req.headers.apikey === 'string' ? req.headers.apikey : '';
  if (!token || token.length > 8192 || !apikey || apikey.length > 8192) return null;
  try {
    // The app's own API key goes along (HSE Auth checks it too).
    const r = await call(`${config.authUrl}/user`, { method: 'GET', headers: { authorization: `Bearer ${token}`, apikey, ...envHeader() } });
    const id = r.json?.id;
    return r.status === 200 && typeof id === 'string' && UUID.test(id) ? id : null;
  } catch {
    throw new HttpError(503, 'Sign-in check is not available right now, try again');
  }
}

async function serviceOnly(req: http.IncomingMessage) {
  const token = tokenOf(req);
  if (await isServiceKey(token)) return;
  if (await userId(req, token))
    throw new HttpError(403, 'Only server code (service key) can send messages: call this from a function or a job');
  throw new HttpError(401, 'Invalid or missing key');
}

async function userOnly(req: http.IncomingMessage): Promise<string> {
  const id = await userId(req, tokenOf(req));
  if (!id) throw new HttpError(401, 'Sign in first');
  return id;
}

const sqlError = (e: unknown) => {
  const m = (e as Error).message ?? '';
  if (/^send_(push|email|whatsapp):/.test(m)) return new HttpError(400, m.replace(/^send_\w+: /, ''));
  return e;
};

// ---------------------------------------------------------------- WhatsApp webhook
const sameText = (a: string, b: string) => {
  const x = createHash('sha256').update(a).digest();
  const y = createHash('sha256').update(b).digest();
  return timingSafeEqual(x, y);
};
const RANK: Record<string, number> = { sent: 1, delivered: 2, read: 3 };

async function whatsappWebhook(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const hook = (await getSettings()).waHook;
  // Meta's one-time address check (when the webhook is saved in the Meta app)
  if (req.method === 'GET') {
    const challenge = url.searchParams.get('hub.challenge') ?? '';
    const token = url.searchParams.get('hub.verify_token') ?? '';
    if (url.searchParams.get('hub.mode') !== 'subscribe' || !hook.verifyToken || !sameText(token, hook.verifyToken) || !/^[\w-]{1,200}$/.test(challenge))
      throw new HttpError(403, 'Verification failed');
    res.writeHead(200, { 'content-type': 'text/plain', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    return res.end(challenge);
  }
  if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed');
  if (!hook.appSecret) throw new HttpError(403, 'WhatsApp delivery status is not set up (Messaging → WhatsApp → App secret)');
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > 1024 * 1024) throw new HttpError(413, 'Body too large');
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks);
  // Every call is signed by Meta with the app secret: anything else is refused.
  const sig = String(req.headers['x-hub-signature-256'] ?? '');
  const want = `sha256=${createHmac('sha256', hook.appSecret).update(raw).digest('hex')}`;
  if (sig.length !== want.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(want))) throw new HttpError(401, 'Bad signature');
  let body: any;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Body must be JSON');
  }
  let updated = 0;
  const touched = new Set<string>();
  for (const entry of Array.isArray(body?.entry) ? body.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const v = change?.value;
      // only our own number (a Meta app can have several)
      if (hook.phoneNumberId && v?.metadata?.phone_number_id && String(v.metadata.phone_number_id) !== hook.phoneNumberId) continue;
      for (const st of Array.isArray(v?.statuses) ? v.statuses.slice(0, 1000) : []) {
        const id = typeof st?.id === 'string' && st.id.length <= 200 ? st.id : null;
        const status = String(st?.status ?? '');
        if (!id) continue;
        const ts = /^\d{9,11}$/.test(String(st?.timestamp ?? '')) ? Number(st.timestamp) : Math.floor(Date.now() / 1000);
        if (status === 'failed') {
          const e = Array.isArray(st.errors) ? st.errors[0] : null;
          const text = `WhatsApp: ${String(e?.error_data?.details ?? e?.message ?? e?.title ?? 'not delivered')}${e?.code ? ` (code ${e.code})` : ''}`.slice(0, 300);
          const r = await pool.query(
            `UPDATE messaging.deliveries d SET status = 'failed', error = $2
               FROM messaging.messages m
              WHERE d.provider_id = $1 AND m.id = d.message_id AND m.channel = 'whatsapp' AND d.status <> 'failed'
              RETURNING d.message_id`,
            [id, text],
          );
          r.rows.forEach((x) => touched.add(x.message_id));
          updated += r.rowCount ?? 0;
        } else if (RANK[status]) {
          const r = await pool.query(
            `UPDATE messaging.deliveries d SET
               delivered_at = CASE WHEN $2 >= 2 THEN coalesce(d.delivered_at, to_timestamp($3)) ELSE d.delivered_at END,
               read_at      = CASE WHEN $2 >= 3 THEN coalesce(d.read_at, to_timestamp($3)) ELSE d.read_at END
               FROM messaging.messages m
              WHERE d.provider_id = $1 AND m.id = d.message_id AND m.channel = 'whatsapp' AND d.status = 'sent'`,
            [id, RANK[status], ts],
          );
          updated += r.rowCount ?? 0;
        }
      }
    }
  }
  if (touched.size) await finish([...touched]);
  // (messages customers send are acknowledged but not stored yet)
  return send(res, 200, { ok: true, updated });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname === '/health') return handle(req, res, url);
  // Which project environment (docs/TECHNICAL.md): set by the gateway from /p/<ref>/…
  try {
    const env = await projects.resolve(req.headers[PROJECT_HEADER]);
    if (!env) return send(res, 404, { error: 'Project not found' });
    await projects.run(env, () => handle(req, res, url));
  } catch (e) {
    console.error('request failed:', (e as Error).message);
    if (!res.headersSent) send(res, 503, { error: 'Service temporarily unavailable' });
  }
});

async function handle(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const path = url.pathname.replace(/\/$/, '');
  try {
    if (path === '/health' && req.method === 'GET') {
      const ok = await projects.defaultPool
        .query('SELECT 1')
        .then(() => true)
        .catch(() => false);
      return send(res, ok ? 200 : 503, { status: ok ? 'ok' : 'db_down', lastTickAt });
    }

    // ------------------------------------------------ WhatsApp delivery status (Meta calls this)
    if (path === `${BASE}/whatsapp/webhook`) return await whatsappWebhook(req, res, url);

    // ------------------------------------------------ devices (apps)
    if (path === `${BASE}/devices` && (req.method === 'POST' || req.method === 'DELETE')) {
      const userId = await userOnly(req);
      const b = await readJson(req);
      const token = typeof b.token === 'string' ? b.token.trim() : '';
      if (token.length < 8 || token.length > 4096 || /\s/.test(token)) throw new HttpError(400, 'token is missing or invalid');
      if (req.method === 'DELETE') {
        await pool.query('DELETE FROM messaging.devices WHERE token = $1 AND user_id = $2', [token, userId]);
        return send(res, 200, { ok: true });
      }
      const platform = b.platform;
      if (platform !== 'ios' && platform !== 'android') throw new HttpError(400, 'platform must be "ios" or "android"');
      const appVersion = typeof b.app_version === 'string' ? b.app_version.slice(0, 50) : null;
      const n = await pool.query('SELECT count(*)::int AS n FROM messaging.devices WHERE user_id = $1', [userId]);
      if (n.rows[0].n >= 20)
        await pool.query(
          `DELETE FROM messaging.devices WHERE id IN (SELECT id FROM messaging.devices WHERE user_id = $1 ORDER BY last_seen_at LIMIT 1)`,
          [userId],
        );
      // One phone = one token: if it was signed in to another account before, it moves to this one.
      const r = await pool.query(
        `INSERT INTO messaging.devices (user_id, platform, token, app_version) VALUES ($1, $2, $3, $4)
         ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform,
           app_version = EXCLUDED.app_version, last_seen_at = now(), disabled_at = NULL, last_error = NULL
         RETURNING id`,
        [userId, platform, token, appVersion],
      );
      return send(res, 200, { id: r.rows[0].id });
    }

    // ------------------------------------------------ minimal push: the app fetches the real text
    const mm = new RegExp(`^${BASE}/messages/([^/]+)$`).exec(path);
    if (mm && req.method === 'GET') {
      const userId = await userOnly(req);
      if (!UUID.test(mm[1]!)) throw new HttpError(404, 'Not found');
      const r = await pool.query(
        `SELECT content FROM messaging.messages WHERE id = $1 AND channel = 'push' AND content->'user_ids' ? $2`,
        [mm[1], userId],
      );
      if (!r.rows[0]) throw new HttpError(404, 'Not found');
      const c = r.rows[0].content;
      return send(res, 200, { id: mm[1], title: c.title, body: c.body, data: c.data ?? {} });
    }

    // ------------------------------------------------ send (server code only)
    if (req.method === 'POST' && [`${BASE}/push`, `${BASE}/email`, `${BASE}/whatsapp`].includes(path)) {
      await serviceOnly(req);
      const b = await readJson(req);
      let id: string;
      try {
        if (path.endsWith('/push')) {
          const ids = Array.isArray(b.user_ids) ? b.user_ids : typeof b.user_id === 'string' ? [b.user_id] : [];
          if (!ids.length || ids.some((x) => typeof x !== 'string' || !UUID.test(x)))
            throw new HttpError(400, 'user_ids must be a list of user ids');
          if (b.data != null && (typeof b.data !== 'object' || Array.isArray(b.data))) throw new HttpError(400, 'data must be an object');
          if (typeof b.title !== 'string' && typeof b.body !== 'string') throw new HttpError(400, 'give a title or a body');
          id = (
            await pool.query(`SELECT messaging.send_push($1::uuid[], $2, $3, $4::jsonb, 'api') AS id`, [
              ids,
              typeof b.title === 'string' ? b.title : '',
              typeof b.body === 'string' ? b.body : '',
              JSON.stringify(b.data ?? {}),
            ])
          ).rows[0].id;
        } else if (path.endsWith('/email')) {
          id = (
            await pool.query(`SELECT messaging.send_email($1, $2, $3, $4, 'api') AS id`, [
              typeof b.to === 'string' ? b.to.trim() : null,
              typeof b.subject === 'string' ? b.subject.replace(/[\r\n]+/g, ' ').trim() : null,
              typeof b.html === 'string' ? b.html : null,
              typeof b.text === 'string' ? b.text : null,
            ])
          ).rows[0].id;
        } else {
          const t = (b.template && typeof b.template === 'object' ? b.template : null) as Record<string, unknown> | null;
          const params = Array.isArray(t?.params) ? t!.params.map(String) : [];
          id = (
            await pool.query(`SELECT messaging.send_whatsapp($1, $2, $3, $4::text[], $5, 'api') AS id`, [
              typeof b.to === 'string' ? b.to : null,
              typeof t?.name === 'string' ? t.name : null,
              typeof t?.language === 'string' ? t.language : 'en',
              params,
              typeof b.text === 'string' ? b.text : null,
            ])
          ).rows[0].id;
        }
      } catch (e) {
        throw sqlError(e);
      }
      const m = await pool.query('SELECT status, recipients FROM messaging.messages WHERE id = $1', [id]);
      void tick();
      return send(res, 202, { id, status: m.rows[0]?.status, recipients: m.rows[0]?.recipients });
    }

    throw new HttpError(404, 'Not found');
  } catch (e) {
    if (e instanceof HttpError) return send(res, e.status, { error: e.message });
    console.error('request failed:', (e as Error).message);
    if (!res.headersSent) send(res, 500, { error: 'Internal error' });
  }
}

startWorker();
server.listen(config.port, '0.0.0.0', () => console.log(`HSE Messaging listening on ${config.port}`));
const stop = () => {
  server.close();
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
