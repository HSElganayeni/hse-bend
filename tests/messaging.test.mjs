// Messaging: provider settings (secrets stay secret), device registration, push to Apple + Android
// (signed requests checked by a stand-in provider), private notifications, dead tokens, retries,
// WhatsApp templates, email checks, who may send. Stand-in providers run as an HSE function; the
// project's own messaging settings are put back at the end.
import { createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { PREFIX, dash, db, env, makeUser, ok, section, sleep, uniq, userToken, waitFor } from './lib.mjs';

const MOCK = `import { createPublicKey, verify } from 'node:crypto';
const j = (s) => JSON.parse(Buffer.from(s, 'base64url').toString());
function jwt(token, pem, ec) {
  try {
    const [h, p, s] = token.split('.');
    const key = ec ? { key: createPublicKey(pem), dsaEncoding: 'ieee-p1363' } : createPublicKey(pem);
    return verify('sha256', Buffer.from(h + '.' + p), key, Buffer.from(s, 'base64url')) ? { h: j(h), p: j(p) } : null;
  } catch { return null; }
}
const out = (o, status = 200, headers = {}) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...headers } });
export default async (req) => {
  const parts = new URL(req.url).pathname.split('/').slice(4);
  const kind = parts[0];
  const auth = req.headers.get('authorization') || '';
  if (kind === 'apns') {
    const t = jwt(auth.replace(/^bearer /i, ''), Deno.env.get('PUB_APNS'), true);
    if (!t || t.h.kid !== 'KEYID12345' || t.p.iss !== 'TEAMID1234') return out({ reason: 'InvalidProviderToken' }, 403);
    if (req.headers.get('apns-topic') !== 'com.hse.test') return out({ reason: 'TopicDisallowed' }, 400);
    const body = await req.json();
    if (!body.aps?.alert?.title || !body.hse_message_id) return out({ reason: 'PayloadEmpty' }, 400);
    const tok = parts[3] || '';
    if (tok.startsWith('dead')) return out({ reason: 'Unregistered' }, 410);
    if (tok.startsWith('cafe')) return out({ reason: 'ServiceUnavailable' }, 503);
    return new Response('', { status: 200, headers: { 'apns-id': 't:' + body.aps.alert.title } });
  }
  if (kind === 'fcm-token') {
    const form = new URLSearchParams(await req.text());
    const t = jwt(form.get('assertion') || '', Deno.env.get('PUB_FCM'), false);
    if (!t || t.p.iss !== 'push@hse-test-project.iam.gserviceaccount.com' || !String(t.p.scope).includes('firebase.messaging'))
      return out({ error: 'invalid_grant' }, 400);
    return out({ access_token: 'fcm-access-ok', expires_in: 3600 });
  }
  if (kind === 'fcm') {
    if (auth !== 'Bearer fcm-access-ok') return out({ error: { status: 'UNAUTHENTICATED' } }, 401);
    const { message } = await req.json();
    if (message.token.startsWith('gone')) return out({ error: { status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] } }, 404);
    return out({ name: 'projects/hse-test-project/messages/' + message.notification.title + '|' + Object.keys(message.data).sort().join(',') });
  }
  if (kind === 'wa') {
    if (auth !== 'Bearer EAAtesttoken1234567890abc') return out({ error: { code: 190, message: 'Invalid OAuth access token' } }, 401);
    if (parts[1] !== 'v25.0' || parts[2] !== '1234567890') return out({ error: { code: 100, message: 'bad path' } }, 400);
    const b = await req.json();
    if (b.to === '966500000001') return out({ error: { code: 131026, message: 'Message undeliverable' } }, 400);
    const params = (b.template?.components?.[0]?.parameters || []).map((p) => p.text).join('+');
    return out({ messages: [{ id: 'wamid.' + b.template.name + '.' + params }] });
  }
  return out({ error: 'unknown' }, 404);
};`;

const hex = (n) => randomBytes(n).toString('hex');

async function api(path, { method = 'POST', token, body } = {}) {
  const r = await fetch(`${env.url}/messaging/v1${path}`, {
    method,
    headers: { apikey: env.anon, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try {
    json = await r.json();
  } catch {
    /* empty */
  }
  return { status: r.status, json };
}

const sessionOf = (user) => userToken(user);

const deliveries = async (id) =>
  (await db.query('SELECT address, status, attempts, error, provider_id, next_attempt_at FROM messaging.deliveries WHERE message_id = $1 ORDER BY id', [id])).rows;
const status = async (id) => (await db.query('SELECT status FROM messaging.messages WHERE id = $1', [id])).rows[0]?.status;
const done = (id) => waitFor(async () => !['queued', undefined].includes(await status(id)), 15000);

export default async function () {
  const saved = (await db.query('SELECT * FROM messaging.settings LIMIT 1')).rows[0];
  const fn = `${PREFIX}-mock-msg-${uniq()}`;
  const messageIds = [];
  const track = (id) => (id && messageIds.push(id), id);

  try {
    section('Messaging · provider settings');
    // set by the dashboard at start; missing on a new install when it started before db-migrate
    ok(/^[0-9a-f]{64}$/.test(saved?.service_key_sha256 ?? ''), 'messaging knows the server key (fingerprint saved at start)');
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const p8 = ec.privateKey.export({ type: 'pkcs8', format: 'pem' });
    const sa = JSON.stringify({
      type: 'service_account',
      project_id: 'hse-test-project',
      client_email: 'push@hse-test-project.iam.gserviceaccount.com',
      private_key: rsa.privateKey.export({ type: 'pkcs8', format: 'pem' }),
      token_uri: 'https://oauth2.googleapis.com/token',
    });
    const apns = { keyId: 'KEYID12345', teamId: 'TEAMID1234', bundleId: 'com.hse.test', sandbox: false };
    let r = await dash('PUT', '/api/messaging/push', { apns: { ...apns, p8: 'not a key' } });
    ok(r.status === 400, 'a wrong .p8 file is refused');
    r = await dash('PUT', '/api/messaging/push', { fcm: { serviceAccount: '{"type":"user"}' } });
    ok(r.status === 400, 'a wrong Firebase file is refused');
    r = await dash('PUT', '/api/messaging/push', { apns: { ...apns, p8 }, fcm: { serviceAccount: sa }, minimal: { on: false } });
    ok(r.status === 200, 'Apple key and Firebase file saved');
    r = await dash('PUT', '/api/messaging/whatsapp', { phoneNumberId: '1234567890', apiVersion: 'v25.0', token: 'EAAtesttoken1234567890abc' });
    ok(r.status === 200, 'WhatsApp settings saved');
    r = await dash('GET', '/api/messaging');
    ok(r.json?.push?.apns?.hasKey && r.json?.push?.fcm?.projectId === 'hse-test-project' && r.json?.whatsapp?.hasToken, 'settings show as connected');
    const raw = JSON.stringify(r.json);
    ok(!raw.includes('PRIVATE KEY') && !raw.includes('EAAtesttoken'), 'secrets are never sent to the browser');
    const row = (await db.query('SELECT apns_p8_enc, fcm_sa_enc, wa_token_enc FROM messaging.settings')).rows[0];
    ok(!/PRIVATE KEY|EAAtest/.test(JSON.stringify(row)), 'secrets are encrypted in the database');

    // stand-in providers (allowed only outside production, only at our own functions address)
    await dash('POST', '/api/functions', { name: fn });
    await dash('PUT', `/api/functions/${fn}/secrets`, { key: 'PUB_APNS', value: ec.publicKey.export({ type: 'spki', format: 'pem' }) });
    await dash('PUT', `/api/functions/${fn}/secrets`, { key: 'PUB_FCM', value: rsa.publicKey.export({ type: 'spki', format: 'pem' }) });
    await dash('PUT', `/api/functions/${fn}/settings`, { access: 'public', timeout_s: 10, memory_mb: 64, service_key: false });
    const dep = await dash('POST', `/api/functions/${fn}/deploy`, { source: MOCK });
    ok(dep.json?.version === 1, 'stand-in providers ready');
    const base = `${env.url}/functions/v1/${fn}`;
    await db.query(`UPDATE messaging.settings SET dev_endpoints = $1`, [
      { apns: `${base}/apns`, fcm: `${base}/fcm`, fcmToken: `${base}/fcm-token`, whatsapp: `${base}/wa` },
    ]);
    await sleep(6000); // settings cache (5 s) + function going live

    section('Messaging · phones register themselves');
    const ua = await makeUser('msga');
    const ub = await makeUser('msgb');
    const uc = await makeUser('msgc');
    const [ta, tb, tc] = [await sessionOf(ua), await sessionOf(ub), await sessionOf(uc)];
    const iosA = hex(32);
    const andA = `fcm-${hex(20)}`;
    r = await api('/devices', { body: { token: iosA, platform: 'ios' } });
    ok(r.status === 401, 'not signed in: refused');
    r = await api('/devices', { token: ta, body: { token: iosA, platform: 'windows' } });
    ok(r.status === 400, 'unknown platform refused');
    r = await api('/devices', { token: ta, body: { token: iosA, platform: 'ios', app_version: '1.0' } });
    const r2 = await api('/devices', { token: ta, body: { token: andA, platform: 'android' } });
    ok(r.status === 200 && r2.status === 200, 'iPhone and Android phone registered');
    await api('/devices', { token: tb, body: { token: `dead${hex(30)}`, platform: 'ios' } });
    await api('/devices', { token: tb, body: { token: `gone-${hex(10)}`, platform: 'android' } });
    await api('/devices', { token: tc, body: { token: `cafe${hex(30)}`, platform: 'ios' } });
    await api('/devices', { method: 'DELETE', token: tb, body: { token: iosA } });
    const still = await db.query('SELECT 1 FROM messaging.devices WHERE token = $1 AND user_id = $2', [iosA, ua.id]);
    ok(still.rowCount === 1, "a user can't remove someone else's phone");

    section('Messaging · push');
    r = await api('/push', { token: ta, body: { user_ids: [ua.id], title: 'x' } });
    ok(r.status === 403, 'users of the app cannot send pushes');
    r = await api('/push', { token: env.service, body: { user_ids: [ua.id], title: 'Hello', body: 'World', data: { order: 7 } } });
    ok(r.status === 202 && r.json?.recipients === 2, 'server code sends to all phones of a user (2)');
    const m1 = track(r.json?.id);
    await done(m1);
    let d = await deliveries(m1);
    ok((await status(m1)) === 'sent' && d.every((x) => x.status === 'sent'), 'delivered to Apple and Google (signed requests accepted)');
    ok(d.some((x) => x.provider_id === 't:Hello') && d.some((x) => x.provider_id?.endsWith('/Hello|hse_message_id,order')), 'title and data arrive');

    r = await api('/push', { token: env.service, body: { user_ids: [ub.id], title: 'To dead phones' } });
    const m2 = track(r.json?.id);
    await done(m2);
    const dev = await db.query('SELECT count(*)::int AS n FROM messaging.devices WHERE user_id = $1 AND disabled_at IS NOT NULL', [ub.id]);
    ok((await status(m2)) === 'failed' && dev.rows[0].n === 2, 'uninstalled apps: marked failed and the phones are switched off');

    r = await api('/push', { token: env.service, body: { user_ids: [uc.id], title: 'Busy Apple' } });
    const m3 = track(r.json?.id);
    await waitFor(async () => (await deliveries(m3))[0]?.attempts === 1 && (await deliveries(m3))[0]?.status === 'queued', 10000);
    d = await deliveries(m3);
    ok(d[0]?.status === 'queued' && /ServiceUnavailable/.test(d[0]?.error ?? '') && new Date(d[0].next_attempt_at) > new Date(), 'provider busy: retried later');

    await dash('PUT', '/api/messaging/push', { minimal: { on: true, title: 'New update', body: 'Open the app' } });
    await sleep(5500);
    r = await api('/push', { token: env.service, body: { user_ids: [ua.id], title: 'Secret title', body: 'Secret body', data: { order: 8 } } });
    const m4 = track(r.json?.id);
    await done(m4);
    d = await deliveries(m4);
    ok(d.some((x) => x.provider_id === 't:New update') && d.some((x) => x.provider_id?.endsWith('/New update|hse_message_id')), 'private notifications: Apple/Google only see the generic text');
    r = await api(`/messages/${m4}`, { method: 'GET', token: ta });
    ok(r.status === 200 && r.json?.title === 'Secret title' && r.json?.data?.order === 8, 'the app fetches the real text');
    r = await api(`/messages/${m4}`, { method: 'GET', token: tb });
    ok(r.status === 404, 'other users cannot read it');
    await dash('PUT', '/api/messaging/push', { minimal: { on: false } });

    section('Messaging · WhatsApp');
    r = await api('/whatsapp', { token: env.service, body: { to: '0500', template: { name: 'order_update' } } });
    ok(r.status === 400, 'phone not in international format: refused');
    r = await api('/whatsapp', { token: env.service, body: { to: '+966 50 000 0000', template: { name: 'order_update', language: 'ar', params: ['Ali', '42'] } } });
    const w1 = track(r.json?.id);
    await done(w1);
    d = await deliveries(w1);
    ok(d[0]?.status === 'sent' && d[0]?.provider_id === 'wamid.order_update.Ali+42', 'approved template with values sent');
    r = await api('/whatsapp', { token: env.service, body: { to: '+966500000001', template: { name: 'order_update' } } });
    const w2 = track(r.json?.id);
    await done(w2);
    d = await deliveries(w2);
    ok(d[0]?.status === 'failed' && /131026/.test(d[0]?.error ?? '') && d[0]?.attempts === 1, "undeliverable: failed with Meta's reason, no retries");

    section('Messaging · WhatsApp delivery status (webhook)');
    const hookUrl = `${env.url}/messaging/v1/whatsapp/webhook`;
    const APP_SECRET = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
    const sign = (raw, secret = APP_SECRET) => 'sha256=' + createHmac('sha256', secret).update(raw).digest('hex');
    const statusCall = (statuses, { secret, phone = '1234567890', sig } = {}) => {
      const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: '1', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phone }, statuses } }] }] });
      return fetch(hookUrl, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': sig ?? sign(raw, secret) }, body: raw });
    };
    const wamid = d0 => d0?.provider_id;
    const wa1 = (await deliveries(w1))[0];
    const now = Math.floor(Date.now() / 1000);
    ok((await statusCall([{ id: wamid(wa1), status: 'delivered', timestamp: String(now) }])).status === 403, 'refused until the app secret is saved');
    let o = (await dash('GET', '/api/messaging')).json;
    const vt = o?.whatsapp?.verifyToken;
    ok(typeof vt === 'string' && vt.length >= 20 && o?.whatsapp?.hasAppSecret === false, 'a verify token was made');
    ok((await dash('PUT', '/api/messaging/whatsapp', { phoneNumberId: '1234567890', apiVersion: 'v25.0', appSecret: 'not-a-secret' })).status === 400, 'a malformed app secret is refused');
    r = await dash('PUT', '/api/messaging/whatsapp', { phoneNumberId: '1234567890', apiVersion: 'v25.0', appSecret: APP_SECRET });
    o = (await dash('GET', '/api/messaging')).json;
    ok(r.status === 200 && o?.whatsapp?.hasAppSecret && o?.whatsapp?.hasToken && o?.whatsapp?.verifyToken === vt && !JSON.stringify(o).includes(APP_SECRET), 'app secret saved (never sent back), token and verify token kept');
    const verify = (token, challenge = '1158201444') => fetch(`${hookUrl}?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(token)}&hub.challenge=${challenge}`);
    r = await verify(vt);
    ok(r.status === 200 && (await r.text()) === '1158201444', "Meta's address check passes with the verify token (no API key needed)");
    ok((await verify('wrong-token-1234567890')).status === 403, 'a wrong verify token is refused');
    ok((await verify(vt, '<script>')).status === 403, 'odd challenge values are refused');
    await sleep(5500); // the service caches settings for 5 s
    ok((await statusCall([{ id: wamid(wa1), status: 'delivered', timestamp: String(now) }], { secret: 'ffffffffffffffffffffffffffffffff' })).status === 401, 'signed with another secret: refused');
    ok((await statusCall([{ id: wamid(wa1), status: 'delivered', timestamp: String(now) }], { sig: 'sha256=00' })).status === 401, 'bad signature: refused');
    r = await statusCall([{ id: wamid(wa1), status: 'delivered', timestamp: String(now) }]);
    ok(r.status === 200 && (await r.json()).updated === 1, 'delivered: recorded');
    r = await statusCall([{ id: wamid(wa1), status: 'read', timestamp: String(now + 5) }]);
    let x = (await dash('GET', `/api/messaging/messages/${w1}`)).json?.deliveries?.[0];
    ok(r.status === 200 && x?.delivered_at && x?.read_at && x.status === 'sent', 'read: recorded');
    await statusCall([{ id: wamid(wa1), status: 'delivered', timestamp: String(now + 50) }]);
    x = (await dash('GET', `/api/messaging/messages/${w1}`)).json?.deliveries?.[0];
    ok(x?.read_at && new Date(x.delivered_at).getTime() === now * 1000, 'a late "delivered" changes nothing');
    const lst = (await dash('GET', '/api/messaging/messages?channel=whatsapp')).json?.messages?.find((m) => m.id === w1);
    ok(lst?.delivered === 1 && lst?.read === 1, 'the log shows it delivered and read');
    r = await statusCall([{ id: wamid(wa1), status: 'delivered' }], { phone: '999999999' });
    ok(r.status === 200 && (await r.json()).updated === 0, "another phone number's updates are ignored");
    r = await api('/whatsapp', { token: env.service, body: { to: '+966500000002', template: { name: 'later_fail' } } });
    const w3 = track(r.json?.id);
    await done(w3);
    const wa3 = (await deliveries(w3))[0];
    r = await statusCall([{ id: wamid(wa3), status: 'failed', timestamp: String(now), errors: [{ code: 131049, title: 'Not delivered', error_data: { details: 'Meta chose not to deliver it' } }] }]);
    const mw3 = (await dash('GET', `/api/messaging/messages/${w3}`)).json;
    ok(r.status === 200 && mw3?.deliveries?.[0]?.status === 'failed' && /131049/.test(mw3.deliveries[0].error) && mw3.message.status === 'failed', 'failed later (after sending): the message shows failed, with the reason');
    ok((await fetch(`${env.url}/p/no-such-project/messaging/v1/whatsapp/webhook?hub.mode=subscribe`)).status === 404, 'an unknown project: 404');

    section('Messaging · email');
    r = await api('/email', { token: env.service, body: { to: 'not-an-address', subject: 'x', html: 'y' } });
    ok(r.status === 400, 'invalid address refused');
    r = await api('/email', { token: env.service, body: { to: `${PREFIX}@hse-test.invalid`, subject: 'Hi', html: '<p>x</p>' } });
    const e1 = track(r.json?.id);
    await done(e1);
    d = await deliveries(e1);
    ok(d[0]?.status === 'failed' && /reserved/.test(d[0]?.error ?? ''), "addresses that can't exist are not sent");
    const viaGateway = await fetch(`${env.url}/auth/v1/admin/email`, {
      method: 'POST',
      headers: { apikey: env.anon, authorization: `Bearer ${env.anon}`, 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'x@example.org', subject: 'x', text: 'y' }),
    });
    ok(viaGateway.status === 401 || viaGateway.status === 403, 'only server code can use the email sender');
    const guessKey = await fetch(`${env.url}/auth/v1/admin/email`, {
      method: 'POST',
      headers: { apikey: env.anon, 'x-hse-internal-key': 'a'.repeat(64), 'content-type': 'application/json' },
      body: JSON.stringify({ to: 'x@example.org', subject: 'x', text: 'y' }),
    });
    ok(guessKey.status === 401 || guessKey.status === 403, 'a guessed internal email key is refused from outside');
    // The same call messaging makes, straight to HSE Auth (an empty body: nothing is sent).
    const toAuth = (key, path = '/admin/email', method = 'POST') =>
      fetch(`http://auth:9999${path}`, {
        method,
        headers: { 'x-hse-internal-key': key, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
        body: method === 'POST' ? '{}' : undefined,
      });
    const realKey = env.internalEmailKey ?? '';
    ok(realKey.length >= 32 && (await toAuth(realKey)).status === 400, 'HSE Auth accepts the internal email key without an API key');
    ok((await toAuth('a'.repeat(realKey.length))).status === 401, 'a wrong internal key is refused');
    ok((await toAuth('é'.repeat(realKey.length))).status === 401, 'a wrong key with odd characters is refused, not an error');
    ok((await toAuth(realKey, '/admin/users', 'GET')).status === 401, 'the internal key opens nothing but emails');
    const realKeyOutside = await fetch(`${env.url}/auth/v1/admin/email`, {
      method: 'POST',
      headers: { apikey: env.anon, 'x-hse-internal-key': realKey, 'content-type': 'application/json' },
      body: '{}',
    });
    ok(realKeyOutside.status === 401 || realKeyOutside.status === 403, 'even the real internal key does nothing from outside');
    // One email all the way, in a throwaway project: it has no mail server, so HSE Auth prints the
    // email instead of sending it (development only). This stack's own mail server is never used.
    const REF = `${PREFIX}-mail`;
    const as = { headers: { 'x-hse-project': REF } };
    const drop = async () => {
      if (!((await dash('GET', '/api/projects')).json?.projects ?? []).some((p) => p.ref === REF)) return;
      await dash('POST', `/api/projects/${REF}/archive`);
      await dash('DELETE', `/api/projects/${REF}`, { confirm: REF });
    };
    await drop();
    try {
      r = await dash('POST', '/api/projects', { name: 'HSE test mail', ref: REF });
      const authSettings = (await dash('GET', '/api/auth-settings', undefined, as)).json;
      const noServer = (authSettings?.settings ?? authSettings)?.smtp?.host === '';
      ok(r.status === 200 && noServer, 'throwaway project without a mail server');
      if (noServer) {
        const key = (await dash('POST', '/api/settings/reveal-service-key', {}, as)).json?.serviceKey;
        const sent = await fetch(`${env.url}/p/${REF}/messaging/v1/email`, {
          method: 'POST',
          headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({ to: `${PREFIX}@hse-test.internal`, subject: 'Hello', html: '<p>x</p>' }),
        }).then((x) => x.json());
        let seen;
        await waitFor(async () => {
          seen = (await dash('GET', `/api/messaging/messages/${sent.id}`, undefined, as)).json?.deliveries?.[0];
          return ['sent', 'failed'].includes(seen?.status);
        }, 15000);
        ok(seen?.status === 'sent', `an email goes from messaging through HSE Auth (${seen?.error ?? seen?.status})`);
      }
    } finally {
      await drop();
    }

    section('Messaging · SQL, dashboard and log');
    const c = await db.connect();
    let asUserResult;
    let sqlId;
    try {
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE authenticated');
      asUserResult = await c.query(`SELECT messaging.send_email('a@b.co', 'x', 'y')`).then(() => 'ran', (e) => e.message);
      await c.query('ROLLBACK');
      await c.query('BEGIN');
      await c.query('SET LOCAL ROLE service_role');
      sqlId = (await c.query(`SELECT messaging.send_push(ARRAY[$1]::uuid[], 'From SQL', 'job') AS id`, [ua.id])).rows[0].id;
      await c.query('COMMIT');
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
    track(sqlId);
    ok(/permission denied/.test(asUserResult), 'app users cannot send from SQL');
    await done(sqlId);
    ok((await status(sqlId)) === 'sent', 'jobs / triggers send with messaging.send_push()');
    r = await dash('POST', '/api/messaging/test', { channel: 'push', email: ua.email, title: 'Dashboard test' });
    const t1 = track(r.json?.id);
    await done(t1);
    ok((await status(t1)) === 'sent', '"Send test" from the dashboard');
    r = await dash('GET', '/api/messaging/messages?channel=push');
    ok(r.json?.messages?.some((m) => m.id === m1 && m.status === 'sent'), 'log lists messages');
    r = await dash('GET', `/api/messaging/messages/${m1}`);
    ok(r.json?.deliveries?.every((x) => x.address.includes('…') && !x.address.includes(iosA)), 'log hides full phone tokens');
    r = await dash('POST', `/api/messaging/messages/${w2}/retry`);
    ok(r.status === 200 && (await status(w2)) !== 'failed', '"Retry failed" sends again');
    r = await dash('GET', '/api/overview');
    ok(r.json?.services?.messaging === true, 'Overview shows Messaging running');
  } finally {
    // the project's own settings back, test messages gone
    if (saved) {
      const cols = Object.keys(saved).filter((c) => c !== 'id');
      await db
        .query(`UPDATE messaging.settings SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')}`, cols.map((c) => saved[c]))
        .catch((e) => console.log('  ! could not restore messaging settings:', e.message));
    }
    if (messageIds.length) await db.query('DELETE FROM messaging.messages WHERE id = ANY ($1::uuid[])', [messageIds]).catch(() => {});
  }
}
