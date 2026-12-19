import http from 'node:http';
import { WebSocketServer } from 'ws';
import { lastDrainAt, startChanges } from './changes.js';
import { config } from './config.js';
import { pool, projects } from './db.js';
import { PROJECT_HEADER } from './projects.js';
import {
  accessToken,
  broadcastFromClient,
  broadcastTo,
  closeConn,
  Conn,
  conns,
  join,
  leave,
  mayBroadcast,
  presenceFromClient,
  privateOnly,
  setPrivateOnly,
  stats,
} from './hub.js';
import { verifyJwt, type Auth } from './jwt.js';
import type { Env } from './projects.js';
import { decode, reply, type Vsn } from './protocol.js';

const BASE = '/realtime/v1';

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const bearer = (h: string | undefined) => (h && /^Bearer\s+/i.test(h) ? h.replace(/^Bearer\s+/i, '') : undefined);
const header = (req: http.IncomingMessage, name: string) => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

/** The API key (query or header) must be one of ours; the user token (if any) decides who it is. */
async function requestAuth(req: http.IncomingMessage, url: URL): Promise<Auth | string> {
  const key = url.searchParams.get('apikey') ?? header(req, 'apikey');
  const k = await verifyJwt(key);
  if (typeof k === 'string') return 'Invalid API key';
  const token = bearer(header(req, 'authorization'));
  if (!token) return k;
  const a = await verifyJwt(token);
  if (a === 'expired') return 'Token has expired';
  if (a === 'invalid') return 'Invalid token';
  return a;
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += c.length;
    if (size > config.maxMessageBytes) throw new Error('too large');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null');
}

// ---------------------------------------------------------------- HTTP: health + REST broadcast
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  try {
    if (url.pathname === '/health' && req.method === 'GET') {
      const db = await projects.defaultPool
        .query('SELECT 1')
        .then(() => true)
        .catch(() => false);
      return json(res, db ? 200 : 503, {
        status: db ? 'ok' : 'db_down',
        ...stats(),
        privateOnly: privateOnly(projects.defaultEnv().id),
        privateOnlyForced: config.privateOnlyForced,
        lastDrainAt,
      });
    }
    if (url.pathname.startsWith(`${BASE}/api/broadcast`) && req.method === 'POST') {
      // Which project environment (docs/TECHNICAL.md): set by the gateway from /p/<ref>/…
      const env = await projects.resolve(req.headers[PROJECT_HEADER]);
      if (!env) return json(res, 404, { error: 'Project not found' });
      return await projects.run(env, () => broadcastRequest(req, res, url));
    }
    return json(res, 404, { error: 'Not found' });
  } catch (e) {
    console.error('request failed:', (e as Error).message);
    if (!res.headersSent) json(res, 500, { error: 'Internal error' });
  }
});

async function broadcastRequest(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  {
    {
      const auth = await requestAuth(req, url);
      if (typeof auth === 'string') return json(res, 401, { error: auth });
      let body: unknown;
      try {
        body = await readJson(req);
      } catch {
        return json(res, 400, { error: 'Body must be JSON (max 256 KB)' });
      }
      // POST /api/broadcast  {messages:[{topic, event, payload, private}]}
      // POST /api/broadcast/<topic>/events/<event>[?private=true]  body = payload
      let messages: { topic: unknown; event: unknown; payload: unknown; private: unknown }[];
      const one = /^\/realtime\/v1\/api\/broadcast\/([^/]+)\/events\/([^/]+)$/.exec(url.pathname);
      if (one) {
        messages = [
          {
            topic: decodeURIComponent(one[1]!),
            event: decodeURIComponent(one[2]!),
            payload: body,
            private: url.searchParams.get('private') === 'true',
          },
        ];
      } else if (url.pathname === `${BASE}/api/broadcast`) {
        const list = (body as { messages?: unknown })?.messages;
        if (!Array.isArray(list) || list.length === 0 || list.length > 100)
          return json(res, 400, { error: 'messages must be a list of 1 to 100 items' });
        messages = list;
      } else return json(res, 404, { error: 'Not found' });

      for (const m of messages) {
        if (typeof m?.topic !== 'string' || !m.topic || m.topic.length > 255 || typeof m.event !== 'string' || m.event.length > 255)
          return json(res, 400, { error: 'each message needs a topic and an event' });
      }
      for (const m of messages) {
        if (!(await mayBroadcast(auth, m.topic as string, m.private === true)))
          return json(res, 403, { error: `Unauthorized: You do not have permissions to write to this Channel topic: ${m.topic}` });
      }
      for (const m of messages) broadcastTo(m.topic as string, m.private === true, m.event as string, m.payload ?? {});
      return json(res, 202, {});
    }
  }
}

// ---------------------------------------------------------------- WebSocket
const wss = new WebSocketServer({ noServer: true, maxPayload: config.maxMessageBytes, perMessageDeflate: false });

server.on('upgrade', (req, socket, head) => {
  const deny = (code: number, text: string) => {
    socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };
  const url = new URL(req.url ?? '/', 'http://x');
  if (url.pathname !== `${BASE}/websocket` && url.pathname !== `${BASE}/websocket/`) return deny(404, 'Not Found');
  // Which project environment (docs/TECHNICAL.md): set by the gateway from /p/<ref>/…
  projects
    .resolve(req.headers[PROJECT_HEADER])
    .then((env) => (env ? projects.run(env, () => upgrade(req, socket, head, url, env, deny)) : deny(404, 'Not Found')))
    .catch(() => deny(503, 'Service Unavailable'));
});

async function upgrade(
  req: http.IncomingMessage,
  socket: Parameters<WebSocketServer['handleUpgrade']>[1],
  head: Buffer,
  url: URL,
  env: Env,
  deny: (code: number, text: string) => void,
) {
  {
  const key = await verifyJwt(url.searchParams.get('apikey') ?? header(req, 'apikey'));
  if (typeof key === 'string') return deny(401, 'Unauthorized');
  const vsnParam = url.searchParams.get('vsn') ?? '1.0.0';
  if (vsnParam !== '1.0.0' && vsnParam !== '2.0.0') return deny(400, 'Bad Request');
  if (conns.size >= config.maxConnections) return deny(503, 'Service Unavailable');

  wss.handleUpgrade(req, socket, head, (ws) => {
    const conn = new Conn(ws, vsnParam as Vsn, key, env);
    conns.add(conn);
    // Socket events don't carry the request's context: every handler runs inside the environment.
    ws.on('message', (data, isBinary) => {
      conn.lastSeen = Date.now();
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      const m = decode(buf, isBinary, conn.vsn);
      if (!m) return;
      conn.queue = conn.queue
        .then(() => (conn.closed ? undefined : projects.run(env, () => handle(conn, m))))
        .catch((e) => console.error('message failed:', (e as Error).message));
    });
    ws.on('close', () => projects.run(env, () => closeConn(conn)));
    ws.on('error', () => projects.run(env, () => closeConn(conn)));
  });
  }
}

async function handle(conn: Conn, m: ReturnType<typeof decode> & object) {
  if (m.topic === 'phoenix') {
    if (m.event === 'heartbeat') conn.send(reply(m, 'ok', {}));
    return;
  }
  if (!conn.take()) {
    if (m.ref) conn.send(reply(m, 'error', { reason: 'Too many messages, slow down' }));
    return;
  }
  if (m.event === 'phx_join') return join(conn, m);
  const ch = conn.channels.get(m.topic);
  if (!ch) {
    if (m.ref) conn.send(reply(m, 'error', { reason: 'unmatched topic' }));
    return;
  }
  switch (m.event) {
    case 'phx_leave':
      conn.send(reply(m, 'ok', {}));
      leave(ch, true);
      return;
    case 'access_token':
      return accessToken(ch, m);
    case 'broadcast':
      return broadcastFromClient(ch, m);
    case 'presence':
      return presenceFromClient(ch, m);
    default:
      if (m.ref) conn.send(reply(m, 'error', { reason: `unknown event ${m.event}` }));
  }
}

// Connections that stopped sending heartbeats are closed.
setInterval(() => {
  const cutoff = Date.now() - config.idleTimeoutMs;
  for (const c of conns) if (c.lastSeen < cutoff) c.ws.terminate();
}, 15_000).unref();

// Settings from the dashboard (each environment's own), re-read every 3 s.
async function loadSettings() {
  await projects.forEach(async () => {
    const r = await pool.query<{ private_only: boolean }>('SELECT private_only FROM realtime.settings LIMIT 1');
    setPrivateOnly(r.rows[0]?.private_only === true);
  }, 'reading realtime settings');
}
await loadSettings();
setInterval(() => void loadSettings(), 3000).unref();

await startChanges();
server.listen(config.port, '0.0.0.0', () => console.log(`HSE Realtime listening on ${config.port}`));

const stop = () => {
  for (const c of conns) c.ws.close(1001, 'server restarting');
  server.close();
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
