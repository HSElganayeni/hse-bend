// Realtime: database changes follow the table's access rules, broadcast, presence,
// private channels (rules on realtime.messages), token checks, REST broadcast.
import { createHmac } from 'node:crypto';
import { client, dash, db, env, makeUser, ok, section, sleep, userClient, userToken, waitFor } from './lib.mjs';

const TABLE = 'hse_test_rt';
const OFF_TABLE = 'hse_test_rt_off';

// Collects events from a channel; `ready` resolves with the subscribe status.
function listen(sb, name, setup, config = {}) {
  const got = [];
  const ch = sb.channel(name, { config });
  setup(ch, got);
  const ready = new Promise((resolve) => {
    const t = setTimeout(() => resolve('TIMED_OUT'), 8000);
    ch.subscribe((status, err) => {
      if (status === 'SUBSCRIBED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        clearTimeout(t);
        resolve(status === 'CHANNEL_ERROR' ? `CHANNEL_ERROR: ${err?.message ?? ''}` : status);
      }
    });
  });
  return { ch, got, ready };
}
const changes = (sb, name, filter, config) =>
  listen(sb, name, (ch, got) => ch.on('postgres_changes', filter, (p) => got.push(p)), config);

function sign(claims, secret = env.jwtSecret) {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${b({ alg: 'HS256', typ: 'JWT' })}.${b(claims)}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

// Each call = a new "device" (its own session) of the user, without the rate-limited password sign-in.
async function signedIn(user) {
  const token = await userToken(user);
  const sb = userClient(token);
  await sb.realtime.setAuth(token);
  return sb;
}

export default async function () {
  let restorePrivateOnly = null;
  const ua = await makeUser('rta');
  const ub = await makeUser('rtb');
  const A = await signedIn(ua);
  const B = await signedIn(ub);
  const all = [A, B];

  try {
    section('Realtime · turn on from the dashboard');
    await db.query(`
      CREATE TABLE public.${TABLE} (id serial PRIMARY KEY, user_id uuid NOT NULL, body text, n int);
      CREATE POLICY own ON public.${TABLE} FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.${TABLE} TO authenticated;
      GRANT USAGE ON SEQUENCE public.${TABLE}_id_seq TO authenticated;
      CREATE TABLE public.${OFF_TABLE} (id serial PRIMARY KEY, body text);
      CREATE TABLE public.hse_test_rt_nopk (body text);`);
    let r = await dash('POST', `/api/tables/${TABLE}/realtime`, { enabled: true });
    ok(r.status === 200, 'switched on');
    r = await dash('GET', `/api/tables/${TABLE}`);
    ok(r.json?.realtime === true, 'table shows Realtime on');
    const trig = await db.query(`SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.${TABLE}'::regclass AND tgname = 'hse_realtime_capture'`);
    ok(trig.rowCount === 1, 'change capture added');
    r = await dash('POST', `/api/tables/hse_test_rt_nopk/realtime`, { enabled: true });
    ok(r.status === 400, 'table without a primary key refused');

    section('Realtime · database changes follow access rules');
    const a = changes(A, 'hse-test-a', { event: '*', schema: 'public', table: TABLE });
    const b = changes(B, 'hse-test-b', { event: '*', schema: 'public', table: TABLE });
    const af = changes(A, 'hse-test-af', { event: 'INSERT', schema: 'public', table: TABLE, filter: 'n=eq.5' });
    const off = changes(A, 'hse-test-off', { event: '*', schema: 'public', table: OFF_TABLE });
    const anonSb = client();
    all.push(anonSb);
    const anon = changes(anonSb, 'hse-test-anon', { event: '*', schema: 'public', table: TABLE });
    const states = await Promise.all([a.ready, b.ready, af.ready, off.ready, anon.ready]);
    ok(states.every((s) => s === 'SUBSCRIBED'), `subscribed (${states.join(', ')})`);

    // the database API notices a new table a moment after it is made
    const t0 = Date.now();
    const known = await waitFor(async () => !(await A.from(TABLE).select('id').limit(1)).error, 10_000);
    ok(known, `the API knows the new table (after ${Date.now() - t0} ms)`);
    const first = await A.from(TABLE).insert({ user_id: ua.id, body: 'from A', n: 1 });
    ok(!first.error, `row added (${first.error ? `${first.error.code} ${first.error.message}` : 'ok'})`);
    await waitFor(() => a.got.length >= 1, 4000);
    ok(a.got[0]?.eventType === 'INSERT' && a.got[0]?.new?.body === 'from A', 'owner gets their insert');
    await B.from(TABLE).insert({ user_id: ub.id, body: 'from B', n: 2 });
    await waitFor(() => b.got.length >= 1, 4000);
    await sleep(800);
    ok(b.got.length === 1 && b.got[0]?.new?.body === 'from B', 'other user gets only their own row');
    ok(a.got.length === 1, "user does not get someone else's row");
    ok(anon.got.length === 0, 'signed-out subscriber gets nothing');

    const { data: rowA } = await A.from(TABLE).select('id').eq('body', 'from A').single();
    await A.from(TABLE).update({ body: 'A edited' }).eq('id', rowA.id);
    await waitFor(() => a.got.length >= 2, 4000);
    const upd = a.got[1];
    ok(upd?.eventType === 'UPDATE' && upd?.new?.body === 'A edited', 'update delivered');
    ok(upd && JSON.stringify(Object.keys(upd.old)) === '["id"]', 'old values: primary key only (access rules on)');

    await A.from(TABLE).insert({ user_id: ua.id, body: 'five', n: 5 });
    await A.from(TABLE).insert({ user_id: ua.id, body: 'six', n: 6 });
    await waitFor(() => af.got.length >= 1, 4000);
    await sleep(800);
    ok(af.got.length === 1 && af.got[0]?.new?.n === 5, 'filter n=eq.5: only the matching row');

    await A.from(TABLE).delete().eq('id', rowA.id);
    await waitFor(() => a.got.some((p) => p.eventType === 'DELETE'), 4000);
    const del = a.got.find((p) => p.eventType === 'DELETE');
    ok(del?.old?.id === rowA.id && !('body' in (del?.old ?? {})), 'delete delivered with the primary key only');

    await db.query(`INSERT INTO public.${OFF_TABLE} (body) VALUES ('x')`);
    await sleep(1200);
    ok(off.got.length === 0, 'table without Realtime: nothing sent');

    // Column grants are respected (REVOKE SELECT (secret) hides it), also for filters.
    await db.query(`
      CREATE TABLE public.hse_test_rt_cols (id serial PRIMARY KEY, user_id uuid NOT NULL, secret text);
      CREATE POLICY own ON public.hse_test_rt_cols FOR SELECT TO authenticated USING (user_id = auth.uid());
      REVOKE ALL ON public.hse_test_rt_cols FROM authenticated;
      GRANT SELECT (id, user_id) ON public.hse_test_rt_cols TO authenticated;`);
    await dash('POST', '/api/tables/hse_test_rt_cols/realtime', { enabled: true });
    const cAll = changes(A, 'hse-test-cols', { event: 'INSERT', schema: 'public', table: 'hse_test_rt_cols' });
    const cFil = changes(A, 'hse-test-cols-f', { event: 'INSERT', schema: 'public', table: 'hse_test_rt_cols', filter: 'secret=eq.s3cret' });
    await Promise.all([cAll.ready, cFil.ready]);
    await db.query(`INSERT INTO public.hse_test_rt_cols (user_id, secret) VALUES ($1, 's3cret')`, [ua.id]);
    await waitFor(() => cAll.got.length >= 1, 4000);
    await sleep(500);
    ok(cAll.got[0]?.new?.user_id === ua.id && !('secret' in (cAll.got[0]?.new ?? {})) && !cAll.got[0]?.columns?.some((c) => c.name === 'secret'),
      'a column the user may not read is left out');
    ok(cFil.got.length === 0, 'a filter on that column gets nothing (no guessing its value)');

    section('Realtime · sessions and tokens');
    const before = b.got.length;
    // The session is revoked on the server; B's channel still holds the old (unexpired) token.
    await db.query('UPDATE auth.sessions SET revoked_at = now() WHERE user_id = $1', [ub.id]);
    await db.query(`INSERT INTO public.${TABLE} (user_id, body) VALUES ($1, 'after revoke')`, [ub.id]);
    await sleep(1500);
    ok(b.got.length === before, 'revoked session gets nothing more');

    const now = Math.floor(Date.now() / 1000);
    const expired = client();
    await expired.realtime.setAuth(sign({ role: 'authenticated', sub: ua.id, exp: now - 10 }));
    const e1 = changes(expired, 'hse-test-exp', { event: '*', schema: 'public', table: TABLE });
    ok(String(await e1.ready).startsWith('CHANNEL_ERROR'), 'expired token refused');
    const forged = client();
    await forged.realtime.setAuth(sign({ role: 'postgres', exp: now + 600 }));
    const e2 = changes(forged, 'hse-test-forged', { event: '*', schema: 'public', table: TABLE });
    ok(String(await e2.ready).startsWith('CHANNEL_ERROR'), 'token with a database admin role refused');
    const internal = changes(B, 'hse-test-internal', { event: '*', schema: 'auth', table: 'users' });
    ok(String(await internal.ready).startsWith('CHANNEL_ERROR'), 'stack schemas (auth) refused');
    all.push(expired, forged);

    r = await fetch(`${env.url}/realtime/v1/websocket?vsn=2.0.0`);
    ok(r.status === 401, 'websocket without an API key: 401');
    const bad = await new Promise((resolve) => {
      const ws = new WebSocket(`${env.url.replace(/^http/, 'ws')}/realtime/v1/websocket?vsn=2.0.0&apikey=${sign({ role: 'anon' }, 'not-our-secret')}`);
      ws.onopen = () => {
        ws.close();
        resolve('open');
      };
      ws.onerror = () => resolve('refused');
      setTimeout(() => resolve('timeout'), 4000);
    });
    ok(bad === 'refused', 'websocket with a fake API key refused');

    section('Realtime · broadcast and presence');
    const c1 = client();
    const c2 = client();
    const c3 = client();
    all.push(c1, c2, c3);
    const room = 'hse-test-room';
    const l1 = listen(c1, room, (ch, got) => ch.on('broadcast', { event: 'ping' }, (p) => got.push(p)), { broadcast: { ack: true } });
    const l2 = listen(c2, room, (ch, got) => {
      ch.on('broadcast', { event: 'ping' }, (p) => got.push(p));
      ch.on('presence', { event: 'sync' }, () => got.push({ sync: ch.presenceState() }));
    });
    const l3 = listen(c3, room, (ch, got) => ch.on('broadcast', { event: 'ping' }, (p) => got.push(p)), { broadcast: { self: true } });
    ok((await Promise.all([l1.ready, l2.ready, l3.ready])).every((s) => s === 'SUBSCRIBED'), 'three clients joined');
    const sent = await l1.ch.send({ type: 'broadcast', event: 'ping', payload: { hello: 1 } });
    ok(sent === 'ok', 'send acknowledged (ack: true)');
    await waitFor(() => l2.got.some((p) => p.payload?.hello === 1), 3000);
    ok(l2.got.some((p) => p.event === 'ping' && p.payload?.hello === 1), 'other client receives the broadcast');
    ok(l1.got.length === 0, 'sender does not receive its own (self: false)');
    await l3.ch.send({ type: 'broadcast', event: 'ping', payload: { me: 3 } });
    await waitFor(() => l3.got.some((p) => p.payload?.me === 3), 3000);
    ok(l3.got.some((p) => p.payload?.me === 3), 'self: true receives its own');

    await l1.ch.track({ name: 'one' });
    const seen = await waitFor(() => {
      const s = l2.ch.presenceState();
      return Object.values(s).flat().some((m) => m.name === 'one');
    }, 4000);
    ok(seen, 'presence: others see who is online');
    await l1.ch.untrack();
    const gone = await waitFor(() => !Object.values(l2.ch.presenceState()).flat().some((m) => m.name === 'one'), 4000);
    ok(gone, 'presence: leaving is seen too');

    r = await fetch(`${env.url}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: { apikey: env.anon, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ topic: room, event: 'ping', payload: { rest: true } }] }),
    });
    ok(r.status === 202, 'REST broadcast accepted');
    await waitFor(() => l2.got.some((p) => p.payload?.rest === true), 3000);
    ok(l2.got.some((p) => p.payload?.rest === true), 'REST broadcast delivered');

    // Older protocol (vsn 1.0.0, JSON objects) — used by some Swift / Kotlin client versions.
    const v1 = await new Promise((resolve) => {
      const ws = new WebSocket(`${env.url.replace(/^http/, 'ws')}/realtime/v1/websocket?vsn=1.0.0&apikey=${env.anon}`);
      const seen = [];
      ws.onopen = () => {
        ws.send(JSON.stringify({ topic: `realtime:${room}`, event: 'phx_join', payload: { config: {} }, ref: '1', join_ref: '1' }));
        ws.send(JSON.stringify({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: '2' }));
      };
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        seen.push(m.event === 'phx_reply' ? `${m.ref}:${m.payload.status}` : m.event);
        if (seen.includes('1:ok') && seen.includes('2:ok') && seen.includes('broadcast')) {
          ws.close();
          resolve(true);
        }
        if (seen.includes('1:ok') && seen.length === 1) l1.ch.send({ type: 'broadcast', event: 'ping', payload: { v1: true } });
      };
      ws.onerror = () => resolve(false);
      setTimeout(() => resolve(seen.join(',')), 4000);
    });
    ok(v1 === true, `older protocol (1.0.0) works: join, heartbeat, broadcast (${v1})`);

    // join (with a token to check) and leave sent back to back, without waiting: handled in that order
    const order = await new Promise((resolve) => {
      const ws = new WebSocket(`${env.url.replace(/^http/, 'ws')}/realtime/v1/websocket?vsn=1.0.0&apikey=${env.anon}`);
      const seen = [];
      ws.onopen = () => {
        ws.send(JSON.stringify({ topic: `realtime:${room}`, event: 'phx_join', payload: { config: {}, access_token: env.anon }, ref: '1', join_ref: '1' }));
        ws.send(JSON.stringify({ topic: `realtime:${room}`, event: 'phx_leave', payload: {}, ref: '2', join_ref: '1' }));
      };
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.event === 'phx_reply') seen.push(`${m.ref}:${m.payload.status}`);
        if (seen.length === 2) {
          ws.close();
          resolve(seen.join(','));
        }
      };
      ws.onerror = () => resolve('error');
      setTimeout(() => resolve(seen.join(',')), 4000);
    });
    ok(order === '1:ok,2:ok', `a leave right after a join is handled after it (${order})`);

    section('Realtime · private channels (rules on realtime.messages)');
    const A2 = await signedIn(ua);
    const A3 = await signedIn(ua);
    const B2 = await signedIn(ub); // a new session (B's first one was revoked above)
    all.push(A2, A3, B2);
    const mine = `hse-test-priv:${ua.id}`;
    let p1 = listen(A2, mine, () => {}, { private: true });
    ok(String(await p1.ready).startsWith('CHANNEL_ERROR'), 'no rules yet: private channel refused');
    await A2.removeChannel(p1.ch);
    await db.query(`
      CREATE POLICY hse_test_rt_read ON realtime.messages FOR SELECT TO authenticated
        USING (realtime.topic() = 'hse-test-priv:' || auth.uid()::text);
      CREATE POLICY hse_test_rt_write ON realtime.messages FOR INSERT TO authenticated
        WITH CHECK (realtime.topic() = 'hse-test-priv:' || auth.uid()::text);`);
    p1 = listen(A2, mine, (ch, got) => ch.on('broadcast', { event: '*' }, (p) => got.push(p)), { private: true });
    const p2 = listen(A3, mine, (ch, got) => ch.on('broadcast', { event: '*' }, (p) => got.push(p)), { private: true });
    ok((await p1.ready) === 'SUBSCRIBED' && (await p2.ready) === 'SUBSCRIBED', 'owner joins their private channel');
    const pb = listen(B2, mine, () => {}, { private: true });
    ok(String(await pb.ready).startsWith('CHANNEL_ERROR'), "other user can't join it");
    const pub = listen(c1, mine, (ch, got) => ch.on('broadcast', { event: '*' }, (p) => got.push(p)));
    await pub.ready;

    await p1.ch.send({ type: 'broadcast', event: 'note', payload: { n: 1 } });
    await waitFor(() => p2.got.some((p) => p.payload?.n === 1), 3000);
    ok(p2.got.some((p) => p.payload?.n === 1), "owner's other device receives it");
    await db.query(`SELECT realtime.send('{"from":"db"}'::jsonb, 'note', $1, true)`, [mine]);
    await waitFor(() => p1.got.some((p) => p.payload?.from === 'db'), 3000);
    ok(p1.got.some((p) => p.payload?.from === 'db'), 'realtime.send() from the database delivered');
    await sleep(500);
    ok(pub.got.length === 0, 'public channel with the same name gets none of it');

    r = await fetch(`${env.url}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: { apikey: env.anon, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ topic: mine, event: 'x', payload: {}, private: true }] }),
    });
    ok(r.status === 403, 'REST broadcast to a private channel without permission: 403');

    section('Realtime · Realtime page and the public-channel switch');
    r = await dash('GET', '/api/realtime');
    ok(r.status === 200 && r.json?.running === true && r.json?.tables?.some((t) => t.name === TABLE && t.realtime), 'page shows status and tables');
    ok(r.json?.privateRules?.some((x) => x.name === 'hse_test_rt_read' && x.cmd === 'SELECT'), 'page lists private-channel rules');
    restorePrivateOnly = r.json?.privateOnly === true;
    const pubSb = client();
    all.push(pubSb);
    const openPub = listen(pubSb, 'hse-test-public', (ch, got) => ch.on('system', {}, (p) => got.push(p)));
    ok((await openPub.ready) === 'SUBSCRIBED', 'public channel open');
    r = await dash('PUT', '/api/realtime/settings', { privateOnly: true });
    ok(r.status === 200, 'public channels turned off');
    await waitFor(() => openPub.got.some((p) => /only allows private/.test(p?.message ?? '')), 6000);
    ok(openPub.got.some((p) => /only allows private/.test(p?.message ?? '')), 'open public channel is closed');
    const lateSb = client();
    all.push(lateSb);
    const late = listen(lateSb, 'hse-test-public-2', () => {});
    ok(String(await late.ready).startsWith('CHANNEL_ERROR'), 'new public channel refused');
    const A4 = await signedIn(ua);
    all.push(A4);
    const stillPriv = listen(A4, mine, () => {}, { private: true });
    ok((await stillPriv.ready) === 'SUBSCRIBED', 'private channels keep working');
    r = await dash('PUT', '/api/realtime/settings', { privateOnly: false });
    await sleep(3500);
    const backSb = client();
    all.push(backSb);
    const back = listen(backSb, 'hse-test-public-3', () => {});
    ok(r.status === 200 && (await back.ready) === 'SUBSCRIBED', 'turned back on: public channels work again');

    section('Realtime · dashboard and logs');
    r = await dash('GET', '/api/overview');
    ok(r.json?.services?.realtime === true && typeof r.json?.stats?.realtime_connections === 'number', 'Overview shows Realtime running');
    r = await dash('POST', `/api/tables/${TABLE}/realtime`, { enabled: false });
    const trig2 = await db.query(`SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.${TABLE}'::regclass AND tgname = 'hse_realtime_capture'`);
    ok(r.status === 200 && trig2.rowCount === 0, 'switched off: capture removed');
    for (const sb of all) if (sb) await sb.removeAllChannels().catch(() => {});
    for (const sb of all) if (sb) sb.realtime.disconnect();
    // Logging of websocket connections (and that the API key never reaches the log)
    // is checked by run.sh after all tests, from the complete gateway log.
  } finally {
    // put the project's own setting back, whatever happened
    if (restorePrivateOnly !== null) await dash('PUT', '/api/realtime/settings', { privateOnly: restorePrivateOnly }).catch(() => {});
    for (const sb of all) if (sb) await sb.removeAllChannels().catch(() => {});
  }
}
