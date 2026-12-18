// Access tokens signed with ES256 keys (auth/src/signing.ts): public keys at /.well-known/jwks.json,
// accepted by every service (REST, storage, functions, realtime, auth), rotation from the dashboard
// without signing anyone out, and no tricks (HS256 with the public key, alg "none").
import { createHmac } from 'node:crypto';
import { claims, dash, db, env, makeUser, ok, section, sleep, waitFor } from './lib.mjs';

const head = (t) => JSON.parse(Buffer.from(t.split('.')[0], 'base64url').toString());
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');

async function signIn(u) {
  const r = await fetch(`${env.url}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: { apikey: env.anon, 'content-type': 'application/json' },
    body: JSON.stringify({ email: u.email, password: u.password }),
  });
  return r.json();
}
async function refresh(rt) {
  const r = await fetch(`${env.url}/auth/v1/token?grant_type=refresh_token`, {
    method: 'POST',
    headers: { apikey: env.anon, 'content-type': 'application/json' },
    body: JSON.stringify({ refresh_token: rt }),
  });
  return r.json();
}
const user = (t) => fetch(`${env.url}/auth/v1/user`, { headers: { apikey: env.anon, authorization: `Bearer ${t}` } });
const rest = (t) => fetch(`${env.url}/rest/v1/`, { headers: { apikey: env.anon, authorization: `Bearer ${t}` } });
const storage = (t) => fetch(`${env.url}/storage/v1/bucket`, { headers: { apikey: env.anon, authorization: `Bearer ${t}` } });
// storage: a token it doesn't trust gives 400/401; a trusted user gets 403 here (listing buckets is for the server key)
// realtime: an untrusted token gives 401 at the broadcast address
const realtimeTrusts = async (t) =>
  (
    await fetch(`${env.url}/realtime/v1/api/broadcast`, {
      method: 'POST',
      headers: { apikey: env.anon, authorization: `Bearer ${t}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ topic: 'hse-test-signing', event: 'ping', payload: {} }] }),
    })
  ).status !== 401;
const storageTrusts = async (t) => ![400, 401].includes((await storage(t)).status);
/** Makes the key(s) that are waiting sign from now on (instead of waiting about a minute). */
const startNow = () => db.query(`UPDATE auth.signing_keys SET active_from = now() - interval '1 second' WHERE active_from > now()`);
// auth keeps its key list 15 s, REST looks for new keys every 15 s
const settle = () => sleep(31_000);

export default async function () {
  section('Signing keys · public keys');
  let r = await fetch(`${env.url}/auth/v1/.well-known/jwks.json`);
  const jwks = await r.json();
  const k0 = jwks.keys?.[0];
  ok(r.status === 200 && k0?.kty === 'EC' && k0.alg === 'ES256' && k0.kid, 'published without an API key (EC P-256, ES256, kid)');
  ok(jwks.keys.every((k) => !k.d), 'no private part in it');

  const u = await makeUser('sign');
  const first = await signIn(u);
  await startNow();
  await settle();

  section('Signing keys · ES256 tokens work everywhere');
  let s = await refresh(first.refresh_token);
  const t1 = s.access_token;
  ok(head(t1).alg === 'ES256' && jwks.keys.some((k) => k.kid === head(t1).kid), `new tokens are ES256 with a published key (${head(t1).kid})`);
  ok((await user(t1)).status === 200, 'auth accepts it');
  ok((await rest(t1)).status !== 401, 'REST (PostgREST) accepts it');
  ok(await storageTrusts(t1), 'storage accepts it');
  ok(await realtimeTrusts(t1), 'realtime accepts it');
  ok(!(await realtimeTrusts(t1.slice(0, -4) + 'AAAA')), 'realtime refuses a broken signature');
  ok((await user(first.access_token)).status === 200, 'an older token (before the key) still works');
  const fnName = `hse-test-sign-${Date.now().toString(36)}`;
  await dash('POST', '/api/functions', { name: fnName, access: 'signed_in' });
  const src = `Deno.serve((req) => new Response(req.headers.get('authorization') ? 'signed in' : 'no token'))`;
  ok((await dash('POST', `/api/functions/${fnName}/deploy`, { source: src })).json?.version === 1, 'a function for signed-in users');
  const fn = async (t) => {
    const x = await fetch(`${env.url}/functions/v1/${fnName}`, { headers: { apikey: env.anon, authorization: `Bearer ${t}` } });
    return { status: x.status, text: await x.text() };
  };
  const called = await waitFor(async () => { const x = await fn(t1); return x.status === 200 ? x : null; }, 15_000);
  ok(called?.text === 'signed in', 'it runs for a user with an ES256 token');
  ok((await fn(t1.slice(0, -4) + 'AAAA')).status === 401, '…not with a broken signature');

  section('Signing keys · no tricks');
  const pub = Buffer.from(JSON.stringify(k0));
  const body = `${b64({ alg: 'HS256', typ: 'JWT', kid: k0.kid })}.${b64({ ...claims(t1) })}`;
  const confused = `${body}.${createHmac('sha256', pub).update(body).digest('base64url')}`;
  ok((await user(confused)).status === 401 && (await rest(confused)).status === 401, 'HS256 signed with the public key: refused');
  const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims(t1))}.`;
  ok((await user(none)).status === 401 && !(await storageTrusts(none)), 'alg "none": refused');
  const [h] = t1.split('.');
  const changed = `${h}.${b64({ ...claims(t1), role: 'service_role' })}.${t1.split('.')[2]}`;
  ok((await rest(changed)).status === 401 && !(await storageTrusts(changed)), 'changed claims with the old signature: refused');

  section('Signing keys · rotation from the dashboard');
  const before = (await dash('GET', '/api/signing-keys')).json?.keys ?? [];
  r = await dash('POST', '/api/signing-keys/rotate', {});
  const after = r.json?.keys ?? [];
  const next = after.find((k) => k.status === 'next');
  ok(r.status === 200 && next && after.some((k) => k.status === 'signing'), 'new key waits; the current one keeps signing until it starts');
  ok(after.length === before.length + 1, 'the old key is still listed');
  await startNow();
  await settle();
  s = await refresh(s.refresh_token);
  const t2 = s.access_token;
  ok(head(t2).alg === 'ES256' && head(t2).kid === next.kid, 'after it starts, tokens use the new key');
  ok((await user(t1)).status === 200 && (await rest(t1)).status !== 401 && (await storageTrusts(t1)), 'tokens of the old key keep working (nobody signed out)');
  ok((await rest(t2)).status !== 401 && (await storageTrusts(t2)), 'tokens of the new key work');
  ok((await fn(t2)).status === 200 && (await fn(t1)).status === 200, 'the function runs with tokens of both keys');
  await dash('DELETE', `/api/functions/${fnName}`, { confirm: fnName });
  const acts = (await db.query(`SELECT 1 FROM hse_dashboard.activity WHERE action = 'signing_key_rotated' AND created_at > now() - interval '5 minutes'`)).rows;
  ok(acts.length > 0, 'rotation is in the activity log');
}
