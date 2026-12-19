import { randomUUID } from 'node:crypto';
import type { WebSocket } from 'ws';
import { config } from './config.js';
import { asUser, projects } from './db.js';
import type { Env } from './projects.js';
import { verifyJwt, type Auth } from './jwt.js';
import { encode, reply, type Msg, type Vsn } from './protocol.js';

// ---------------------------------------------------------------- types
export type ChangeEvent = '*' | 'INSERT' | 'UPDATE' | 'DELETE';
export interface Filter {
  column: string;
  op: 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte' | 'in';
  value: string | string[];
}
export interface Binding {
  id: number;
  event: ChangeEvent;
  schema: string; // '*' = any
  table: string | null; // null / '*' = any
  filter: Filter | null;
  echo: Record<string, unknown>; // returned to the client exactly as sent
}

const INTERNAL_SCHEMAS = /^(auth|storage|realtime|extensions|information_schema|pg_.*|hse_.*)$/;
const NAME = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const FILTER = /^([^=]{1,63})=(eq|neq|lt|lte|gt|gte|in)\.([\s\S]{0,1000})$/;

let nextBindingId = 1;

export class Channel {
  joinRef: string | null;
  sub: string; // topic without "realtime:" (what realtime.topic() returns)
  presenceKey: string;
  tracked: { ref: string; meta: Record<string, unknown> } | null = null;
  canWrite: { broadcast?: boolean; presence?: boolean } = {};
  expTimer: NodeJS.Timeout | null = null;
  constructor(
    public conn: Conn,
    public topic: string,
    public auth: Auth,
    public isPrivate: boolean,
    public self: boolean,
    public ack: boolean,
    public presenceEnabled: boolean,
    presenceKey: string,
    public bindings: Binding[],
    joinRef: string | null,
  ) {
    this.joinRef = joinRef;
    this.sub = topic.replace(/^realtime:/, '');
    this.presenceKey = presenceKey;
  }
  get room() {
    return roomKey(this.topic, this.isPrivate, this.conn.env.id);
  }
  push(event: string, payload: unknown) {
    this.conn.send({ join_ref: this.joinRef, ref: null, topic: this.topic, event, payload });
  }
}

export class Conn {
  channels = new Map<string, Channel>();
  lastSeen = Date.now();
  tokens: number;
  lastRefill = Date.now();
  closed = false;
  /** messages are handled one after the other: a leave sent right after a join must see the channel */
  queue: Promise<void> = Promise.resolve();
  constructor(
    public ws: WebSocket,
    public vsn: Vsn,
    public keyAuth: Auth,
    public env: Env, // the project environment it connected to (docs/TECHNICAL.md)
  ) {
    this.tokens = config.messagesPerSecond * 2;
  }
  send(m: Msg) {
    if (this.closed || this.ws.readyState !== 1) return;
    if (this.ws.bufferedAmount > 8 * 1024 * 1024) {
      this.ws.terminate(); // can't keep up: drop it rather than grow memory
      return;
    }
    this.ws.send(encode(m, this.vsn));
  }
  /** Token bucket: true when the message may go through. */
  take(): boolean {
    const now = Date.now();
    const cap = config.messagesPerSecond * 2;
    this.tokens = Math.min(cap, this.tokens + ((now - this.lastRefill) / 1000) * config.messagesPerSecond);
    this.lastRefill = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

// ---------------------------------------------------------------- registries
export const conns = new Set<Conn>();
const rooms = new Map<string, Set<Channel>>(); // broadcast + presence
export const changeChannels = new Set<Channel>(); // channels with postgres_changes bindings
// room → presence key → phx_ref → meta
const presence = new Map<string, Map<string, Map<string, Record<string, unknown>>>>();

// Rooms never span project environments.
const roomKey = (topic: string, isPrivate: boolean, envId = projects.current().id) =>
  `${envId}|${isPrivate ? 'private' : 'public'}|${topic}`;

// "Only private channels" is a per-environment setting (realtime.settings in its database).
const privateOnlyByEnv = new Map<string, boolean>();
export const privateOnly = (envId = projects.current().id) => config.privateOnlyForced || privateOnlyByEnv.get(envId) === true;

export function stats() {
  let channels = 0;
  for (const c of conns) channels += c.channels.size;
  return { connections: conns.size, channels };
}

/** Dashboard switch: public channels off → close the open ones. */
export function setPrivateOnly(on: boolean) {
  const env = projects.current();
  const before = privateOnly(env.id);
  privateOnlyByEnv.set(env.id, on);
  const value = privateOnly(env.id);
  if (value === before || !value) return;
  for (const conn of conns)
    if (conn.env.id === env.id)
    for (const ch of [...conn.channels.values()])
      if (!ch.isPrivate) {
        ch.push('system', {
          status: 'error',
          extension: 'system',
          message: 'This project only allows private channels',
          channel: ch.sub,
        });
        leave(ch, true);
      }
}

// ---------------------------------------------------------------- permission checks (private channels)
// Supabase semantics: SELECT on realtime.messages = may receive, INSERT = may send.
async function canRead(auth: Auth, sub: string, extension: 'broadcast' | 'presence'): Promise<boolean> {
  if (auth.role === 'service_role') return true;
  let probe = '';
  try {
    return await asUser(
      auth,
      async (c) => (await c.query('SELECT 1 FROM realtime.messages WHERE id = $1', [probe])).rowCount === 1,
      {
        topic: sub,
        before: async (c) => {
          probe = (await c.query('SELECT realtime.hse_probe($1, $2) AS id', [sub, extension])).rows[0].id;
        },
      },
    );
  } catch {
    return false;
  }
}

async function canSend(auth: Auth, sub: string, extension: 'broadcast' | 'presence'): Promise<boolean> {
  if (auth.role === 'service_role') return true;
  try {
    return await asUser(
      auth,
      async (c) => {
        await c.query(`INSERT INTO realtime.messages (topic, extension, private, payload) VALUES ($1, $2, true, '{}')`, [
          sub,
          extension,
        ]);
        return true;
      },
      { topic: sub },
    );
  } catch {
    return false;
  }
}

export async function mayBroadcast(auth: Auth, sub: string, isPrivate: boolean): Promise<boolean> {
  if (!isPrivate) return !privateOnly();
  return canSend(auth, sub, 'broadcast');
}

// ---------------------------------------------------------------- join
function parseBindings(list: unknown): Binding[] | string {
  if (list == null) return [];
  if (!Array.isArray(list)) return 'postgres_changes must be a list';
  if (list.length > config.maxBindingsPerChannel) return `at most ${config.maxBindingsPerChannel} postgres_changes per channel`;
  const out: Binding[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') return 'invalid postgres_changes entry';
    const event = String(raw.event ?? '*').toUpperCase();
    if (!['*', 'INSERT', 'UPDATE', 'DELETE'].includes(event)) return `unknown event "${raw.event}"`;
    const schema = raw.schema == null ? '*' : String(raw.schema);
    if (schema !== '*' && (!NAME.test(schema) || INTERNAL_SCHEMAS.test(schema))) return `schema "${schema}" can't be used`;
    const table = raw.table == null || raw.table === '' || raw.table === '*' ? null : String(raw.table);
    if (table !== null && !NAME.test(table)) return `invalid table name "${table}"`;
    let filter: Filter | null = null;
    if (raw.filter != null && raw.filter !== '') {
      const m = FILTER.exec(String(raw.filter));
      if (!m) return `invalid filter "${raw.filter}" (use column=eq.value)`;
      const [, column, op, val] = m as unknown as [string, string, Filter['op'], string];
      let value: string | string[] = val;
      if (op === 'in') {
        const inner = /^\((.*)\)$/s.exec(val);
        if (!inner) return 'in filter must look like column=in.(a,b,c)';
        value = inner[1]!.split(',').map((s) => s.trim().replace(/^"(.*)"$/, '$1'));
        if (value.length > 100) return 'in filter: at most 100 values';
      }
      filter = { column: column.trim(), op, value };
    }
    out.push({ id: nextBindingId++, event: event as ChangeEvent, schema, table, filter, echo: raw });
  }
  return out;
}

function err(conn: Conn, m: Msg, reason: string) {
  conn.send(reply(m, 'error', { reason }));
}

export async function join(conn: Conn, m: Msg) {
  const topic = m.topic;
  if (!topic.startsWith('realtime:') || topic.length > 255 + 9) return err(conn, m, 'invalid topic');
  if (!conn.channels.has(topic) && conn.channels.size >= config.maxChannelsPerConnection)
    return err(conn, m, `too many channels on one connection (max ${config.maxChannelsPerConnection})`);
  const p = m.payload && typeof m.payload === 'object' ? m.payload : {};
  const cfg = p.config && typeof p.config === 'object' ? p.config : {};

  let auth = conn.keyAuth;
  if (p.access_token != null) {
    const a = await verifyJwt(p.access_token);
    if (a === 'expired') return err(conn, m, 'Token has expired');
    if (a === 'invalid') return err(conn, m, 'Invalid token');
    auth = a;
  }
  const isPrivate = cfg.private === true;
  if (!isPrivate && privateOnly()) return err(conn, m, 'This project only allows private channels');

  const bindings = parseBindings(cfg.postgres_changes);
  if (typeof bindings === 'string') return err(conn, m, bindings);

  const presenceEnabled = cfg.presence?.enabled === true;
  let key = cfg.presence?.key;
  key = typeof key === 'string' && key.length > 0 && key.length <= 255 ? key : randomUUID();
  const sub = topic.replace(/^realtime:/, '');

  if (isPrivate) {
    const ok = (await canRead(auth, sub, 'broadcast')) && (!presenceEnabled || (await canRead(auth, sub, 'presence')));
    if (!ok) return err(conn, m, `Unauthorized: You do not have permissions to read from this Channel topic: ${sub}`);
  }
  if (conn.closed) return;

  const old = conn.channels.get(topic);
  if (old) leave(old, false); // a re-join replaces the old one

  const ch = new Channel(
    conn,
    topic,
    auth,
    isPrivate,
    cfg.broadcast?.self === true,
    cfg.broadcast?.ack === true,
    presenceEnabled,
    key,
    bindings,
    m.join_ref ?? m.ref,
  );
  conn.channels.set(topic, ch);
  let room = rooms.get(ch.room);
  if (!room) rooms.set(ch.room, (room = new Set()));
  room.add(ch);
  if (bindings.length) changeChannels.add(ch);
  scheduleExpiry(ch);

  conn.send(
    reply(m, 'ok', {
      postgres_changes: bindings.map((b) => ({ ...b.echo, id: b.id })),
    }),
  );
  if (bindings.length)
    ch.push('system', { status: 'ok', message: 'Subscribed to PostgreSQL', extension: 'postgres_changes', channel: sub });
  if (presenceEnabled) ch.push('presence_state', presenceState(ch.room));
}

function scheduleExpiry(ch: Channel) {
  if (ch.expTimer) clearTimeout(ch.expTimer);
  ch.expTimer = null;
  if (ch.auth.exp === null) return;
  const ms = ch.auth.exp * 1000 - Date.now();
  const wait = Math.min(Math.max(ms, 0), 2_000_000_000);
  ch.expTimer = setTimeout(() => {
    if (ch.auth.exp !== null && ch.auth.exp * 1000 <= Date.now()) {
      ch.push('system', { status: 'error', extension: 'system', message: 'Token has expired', channel: ch.sub });
      leave(ch, true);
    } else scheduleExpiry(ch);
  }, wait);
  ch.expTimer.unref();
}

/** Removes a channel. `notify` sends phx_close to the client. */
export function leave(ch: Channel, notify: boolean) {
  const conn = ch.conn;
  if (conn.channels.get(ch.topic) === ch) conn.channels.delete(ch.topic);
  if (ch.expTimer) clearTimeout(ch.expTimer);
  rooms.get(ch.room)?.delete(ch);
  if (rooms.get(ch.room)?.size === 0) rooms.delete(ch.room);
  changeChannels.delete(ch);
  untrack(ch);
  if (notify) ch.push('phx_close', {});
}

export function closeConn(conn: Conn) {
  conn.closed = true;
  for (const ch of [...conn.channels.values()]) leave(ch, false);
  conns.delete(conn);
}

// ---------------------------------------------------------------- token refresh
export async function accessToken(ch: Channel, m: Msg) {
  const a = await verifyJwt(m.payload?.access_token);
  if (a === 'expired' || a === 'invalid') {
    ch.push('system', {
      status: 'error',
      extension: 'system',
      message: a === 'expired' ? 'Token has expired' : 'Invalid token',
      channel: ch.sub,
    });
    leave(ch, true);
    return;
  }
  if (ch.isPrivate) {
    const ok = (await canRead(a, ch.sub, 'broadcast')) && (!ch.presenceEnabled || (await canRead(a, ch.sub, 'presence')));
    if (!ok) {
      ch.push('system', { status: 'error', extension: 'system', message: 'Unauthorized', channel: ch.sub });
      leave(ch, true);
      return;
    }
  }
  ch.auth = a;
  ch.canWrite = {};
  scheduleExpiry(ch);
}

// ---------------------------------------------------------------- broadcast
export async function broadcastFromClient(ch: Channel, m: Msg) {
  const p = m.payload ?? {};
  if (typeof p.event !== 'string' || p.event.length > 255) {
    if (m.ref) err(ch.conn, m, 'broadcast needs an event name');
    return;
  }
  if (ch.isPrivate) {
    if (ch.canWrite.broadcast === undefined) ch.canWrite.broadcast = await canSend(ch.auth, ch.sub, 'broadcast');
    if (!ch.canWrite.broadcast) {
      if (ch.ack) err(ch.conn, m, 'Unauthorized: You do not have permissions to write to this Channel topic');
      return;
    }
  }
  deliverBroadcast(ch.room, ch.topic, p.event, p.payload, ch.self ? null : ch);
  if (ch.ack) ch.conn.send(reply(m, 'ok', {}));
}

/** Sends a broadcast to every channel in the room (except `skip`). */
export function deliverBroadcast(room: string, topic: string, event: string, payload: unknown, skip: Channel | null) {
  const set = rooms.get(room);
  if (!set) return;
  for (const ch of set) {
    if (ch === skip) continue;
    ch.push('broadcast', { type: 'broadcast', event, payload });
  }
}

export function broadcastTo(sub: string, isPrivate: boolean, event: string, payload: unknown) {
  const topic = `realtime:${sub}`;
  deliverBroadcast(roomKey(topic, isPrivate), topic, event, payload, null);
}

// ---------------------------------------------------------------- presence
function presenceState(room: string) {
  const out: Record<string, { metas: Record<string, unknown>[] }> = {};
  const byKey = presence.get(room);
  if (!byKey) return out;
  for (const [key, refs] of byKey) {
    out[key] = { metas: [...refs].map(([ref, meta]) => ({ ...meta, phx_ref: ref })) };
  }
  return out;
}

function pushDiff(room: string, joins: object, leaves: object) {
  const set = rooms.get(room);
  if (!set) return;
  for (const ch of set) if (ch.presenceEnabled) ch.push('presence_diff', { joins, leaves });
}

export async function presenceFromClient(ch: Channel, m: Msg) {
  const p = m.payload ?? {};
  if (p.event === 'untrack') {
    untrack(ch);
    ch.conn.send(reply(m, 'ok', {}));
    return;
  }
  if (p.event !== 'track') return err(ch.conn, m, 'unknown presence event');
  const meta = p.payload && typeof p.payload === 'object' && !Array.isArray(p.payload) ? p.payload : {};
  if (Buffer.byteLength(JSON.stringify(meta)) > config.maxPresenceBytes)
    return err(ch.conn, m, `presence payload too large (max ${config.maxPresenceBytes / 1024} KB)`);
  if (ch.isPrivate) {
    if (ch.canWrite.presence === undefined) ch.canWrite.presence = await canSend(ch.auth, ch.sub, 'presence');
    if (!ch.canWrite.presence)
      return err(ch.conn, m, 'Unauthorized: You do not have permissions to track presence on this Channel topic');
  }
  if (ch.conn.channels.get(ch.topic) !== ch) return; // left meanwhile
  const ref = randomUUID();
  const leaves: Record<string, unknown> = {};
  if (ch.tracked) {
    removePresence(ch.room, ch.presenceKey, ch.tracked.ref);
    leaves[ch.presenceKey] = { metas: [{ ...ch.tracked.meta, phx_ref: ch.tracked.ref }] };
  }
  ch.tracked = { ref, meta };
  let byKey = presence.get(ch.room);
  if (!byKey) presence.set(ch.room, (byKey = new Map()));
  let refs = byKey.get(ch.presenceKey);
  if (!refs) byKey.set(ch.presenceKey, (refs = new Map()));
  refs.set(ref, meta);
  ch.conn.send(reply(m, 'ok', {}));
  pushDiff(ch.room, { [ch.presenceKey]: { metas: [{ ...meta, phx_ref: ref }] } }, leaves);
}

function removePresence(room: string, key: string, ref: string) {
  const byKey = presence.get(room);
  const refs = byKey?.get(key);
  refs?.delete(ref);
  if (refs && refs.size === 0) byKey!.delete(key);
  if (byKey && byKey.size === 0) presence.delete(room);
}

function untrack(ch: Channel) {
  if (!ch.tracked) return;
  const { ref, meta } = ch.tracked;
  ch.tracked = null;
  removePresence(ch.room, ch.presenceKey, ref);
  pushDiff(ch.room, {}, { [ch.presenceKey]: { metas: [{ ...meta, phx_ref: ref }] } });
}
