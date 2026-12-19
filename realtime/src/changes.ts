// Database changes: drained from realtime.changes (filled by the capture triggers), matched to
// subscriptions, checked against the table's access rules AS EACH SUBSCRIBER, then delivered.
import pg from 'pg';
import { config } from './config.js';
import { asUser, ident, pool, projects, tableInfo, type TableInfo } from './db.js';
import type { Env } from './projects.js';
import { broadcastTo, changeChannels, type Binding, type Channel, type Filter } from './hub.js';
import type { Auth } from './jwt.js';

interface Change {
  id: string;
  relid: number;
  type: 'INSERT' | 'UPDATE' | 'DELETE' | 'BROADCAST';
  record: Record<string, unknown> | null;
  old_record: Record<string, unknown> | null;
  created_at: Date;
}

export let lastDrainAt = 0;

// One LISTEN connection and one drain loop per project environment (docs/TECHNICAL.md).
interface EnvState {
  draining: boolean;
  again: boolean;
  client: pg.Client | null;
  stopped: boolean;
}
const states = new Map<string, EnvState>();

export async function startChanges() {
  // A queue left over from a stop is stale: subscribers have reconnected since.
  await projects.forEach(async () => {
    await pool.query(`DELETE FROM realtime.changes WHERE created_at < now() - interval '1 minute'`);
  }, 'clearing old changes');
  await syncListeners();
  setInterval(() => void syncListeners().catch((e) => console.error('listeners:', e.message)), 5000).unref();
  setInterval(() => void projects.forEach(async (env) => drain(env), 'drain'), 1000).unref();
}

async function syncListeners() {
  const envs = await projects.all();
  for (const env of envs) if (!states.has(env.id)) {
    const st: EnvState = { draining: false, again: false, client: null, stopped: false };
    states.set(env.id, st);
    listen(env, st);
  }
  for (const [id, st] of states) {
    if (envs.some((e) => e.id === id)) continue;
    st.stopped = true;
    st.client?.end().catch(() => {});
    states.delete(id);
  }
}

function listen(env: Env, st: EnvState) {
  if (st.stopped) return;
  const c = new pg.Client({ connectionString: env.dbUrl, application_name: 'hse-realtime-listen' });
  st.client = c;
  const retry = () => {
    c.removeAllListeners();
    c.end().catch(() => {});
    setTimeout(() => listen(env, st), 2000);
  };
  c.on('error', (e) => {
    console.error(`[${env.ref}] listen connection lost:`, e.message);
    retry();
  });
  c.on('notification', () => void projects.run(env, () => drain(env)));
  c.connect()
    .then(() => c.query('LISTEN hse_realtime'))
    .catch((e) => {
      console.error(`[${env.ref}] listen failed:`, e.message);
      retry();
    });
}

/** Delivers queued changes of one environment (runs inside it). */
async function drain(env: Env) {
  const st = states.get(env.id);
  if (!st) return;
  if (st.draining) {
    st.again = true;
    return;
  }
  st.draining = true;
  try {
    do {
      st.again = false;
      for (;;) {
        const r = await pool.query<Change>(
          `DELETE FROM realtime.changes WHERE id IN (
             SELECT id FROM realtime.changes ORDER BY id LIMIT 200)
           RETURNING id, relid::int AS relid, type, record, old_record, created_at`,
        );
        lastDrainAt = Date.now();
        const rows = r.rows.sort((a, b) => Number(a.id) - Number(b.id));
        for (const ch of rows) await deliver(ch).catch((e) => console.error('change delivery failed:', e.message));
        if (rows.length < 200) break;
      }
    } while (st.again);
  } catch (e) {
    console.error(`[${env.ref}] drain failed:`, (e as Error).message);
  } finally {
    st.draining = false;
  }
}

// ---------------------------------------------------------------- matching
function compare(a: unknown, b: string): number | null {
  if (a === null || a === undefined) return null;
  const an = typeof a === 'number' ? a : Number(a);
  const bn = Number(b);
  if (typeof a !== 'boolean' && b.trim() !== '' && Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
  const as = typeof a === 'object' ? JSON.stringify(a) : String(a);
  return as < b ? -1 : as > b ? 1 : 0;
}

function filterMatches(f: Filter, row: Record<string, unknown> | null): boolean {
  if (!row || !(f.column in row)) return false;
  const v = row[f.column];
  if (f.op === 'in') return (f.value as string[]).some((x) => compare(v, x) === 0);
  const c = compare(v, f.value as string);
  if (c === null) return false;
  switch (f.op) {
    case 'eq':
      return c === 0;
    case 'neq':
      return c !== 0;
    case 'lt':
      return c < 0;
    case 'lte':
      return c <= 0;
    case 'gt':
      return c > 0;
    case 'gte':
      return c >= 0;
  }
  return false;
}

function bindingMatches(b: Binding, info: TableInfo, type: string, row: Record<string, unknown> | null) {
  if (b.schema !== '*' && b.schema !== info.schema) return false;
  if (b.table !== null && b.table !== info.table) return false;
  if (b.event !== '*' && b.event !== type) return false;
  if (b.filter && !filterMatches(b.filter, row)) return false;
  return true;
}

const pick = (row: Record<string, unknown> | null, keys: string[]) => {
  const out: Record<string, unknown> = {};
  if (row) for (const k of keys) if (k in row) out[k] = row[k];
  return out;
};

// ---------------------------------------------------------------- access check (as the subscriber)
/**
 * May this subscriber see the change? Returns the columns they may read (column grants are
 * respected: e.g. REVOKE SELECT (salary) hides that column), or null when not visible at all.
 */
async function visible(
  auth: Auth,
  info: TableInfo,
  relid: number,
  type: string,
  record: Record<string, unknown> | null,
): Promise<Set<string> | null> {
  try {
    return await asUser(auth, async (c) => {
      const colsOk = await c.query<{ name: string }>(
        `SELECT attname AS name FROM pg_attribute
          WHERE attrelid = $1 AND attnum > 0 AND NOT attisdropped
            AND has_column_privilege(current_user, $1::oid, attnum, 'SELECT')`,
        [relid],
      );
      const allowed = new Set(colsOk.rows.map((x) => x.name));
      if (auth.role === 'service_role') return allowed;
      // DELETE: the row is gone, so only "may this user read this table at all" can be checked.
      // Tables without a primary key can't be checked row by row: only without access rules.
      if (type === 'DELETE' || info.pk.length === 0) {
        if (type !== 'DELETE' && info.rls) return null;
        const r = await c.query(`SELECT has_table_privilege(current_user, $1::oid, 'SELECT') AS ok`, [relid]);
        return r.rows[0]?.ok === true ? allowed : null;
      }
      const tbl = `${ident(info.schema)}.${ident(info.table)}`;
      const cols = info.pk.map((k) => `t.${ident(k)}`).join(', ');
      const rcols = info.pk.map((k) => `r.${ident(k)}`).join(', ');
      const r = await c.query(
        `SELECT 1 FROM ONLY ${tbl} t WHERE (${cols}) = (SELECT ${rcols} FROM jsonb_populate_record(NULL::${tbl}, $1::jsonb) r)`,
        [JSON.stringify(record)],
      );
      return (r.rowCount ?? 0) > 0 ? allowed : null;
    });
  } catch {
    return null; // no grant, revoked session, … → not delivered
  }
}

const only = (row: unknown, cols: Set<string>) =>
  row && typeof row === 'object'
    ? Object.fromEntries(Object.entries(row as Record<string, unknown>).filter(([k]) => cols.has(k)))
    : row;

// ---------------------------------------------------------------- delivery
async function deliver(change: Change) {
  if (change.type === 'BROADCAST') {
    const r = change.record ?? {};
    if (typeof r.topic === 'string' && typeof r.event === 'string')
      broadcastTo(r.topic, r.private !== false, r.event, r.payload ?? {});
    return;
  }
  const envId = projects.current().id;
  if (![...changeChannels].some((ch) => ch.conn.env.id === envId)) return;
  const info = await tableInfo(change.relid);
  if (!info) return;

  // Old values: only the primary key when access rules are on (like Supabase), or when the
  // table doesn't keep full old rows (REPLICA IDENTITY FULL).
  const old = change.old_record
    ? info.rls || !info.replicaFull
      ? pick(change.old_record, info.pk)
      : change.old_record
    : null;
  const row = change.type === 'DELETE' ? old : change.record;

  const matches: { ch: Channel; ids: number[] }[] = [];
  for (const ch of changeChannels) {
    if (ch.conn.env.id !== envId) continue; // other project environments never see these changes
    const ids = ch.bindings.filter((b) => bindingMatches(b, info, change.type, row)).map((b) => b.id);
    if (ids.length) matches.push({ ch, ids });
  }
  if (!matches.length) return;

  let record = change.record;
  const errors: string[] = [];
  if (record && Buffer.byteLength(JSON.stringify(record)) > config.maxChangeBytes) {
    record = pick(record, info.pk);
    errors.push('Error 413: Payload Too Large');
  }
  const data: Record<string, unknown> = {
    schema: info.schema,
    table: info.table,
    commit_timestamp: new Date(change.created_at).toISOString(),
    type: change.type,
    columns: info.columns,
    errors: errors.length ? errors : null,
  };
  if (change.type !== 'DELETE') data.record = record;
  if (change.type !== 'INSERT') data.old_record = old ?? {};

  // One check per distinct subscriber identity.
  const groups = new Map<string, { auth: Auth; items: typeof matches }>();
  for (const m of matches) {
    const g = groups.get(m.ch.auth.key);
    if (g) g.items.push(m);
    else groups.set(m.ch.auth.key, { auth: m.ch.auth, items: [m] });
  }
  await Promise.all(
    [...groups.values()].map(async (g) => {
      const cols = await visible(g.auth, info, change.relid, change.type, change.record);
      if (!cols) return;
      const all = info.columns.every((c) => cols.has(c.name));
      const out = all
        ? data
        : {
            ...data,
            columns: info.columns.filter((c) => cols.has(c.name)),
            ...('record' in data ? { record: only(data.record, cols) } : {}),
            ...('old_record' in data ? { old_record: only(data.old_record, cols) } : {}),
          };
      for (const { ch, ids } of g.items) {
        if (ch.conn.channels.get(ch.topic) !== ch) continue; // left meanwhile
        // A filter on a column the user may not read would leak its value: such bindings get nothing.
        const okIds = ids.filter((id) => {
          const f = ch.bindings.find((b) => b.id === id)?.filter;
          return !f || cols.has(f.column);
        });
        if (okIds.length) ch.push('postgres_changes', { ids: okIds, data: out });
      }
    }),
  );
}
