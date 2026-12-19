// "New keys" for one environment (docs/TECHNICAL.md, "Keys"): old keys and tokens are refused,
// new ones work, signed-in users stay signed in, saved secrets stay readable.
// Uses the test project of multiproject.test.mjs (hse-test-mp + hse-test-mp-dev, kept between runs).
import { dash, env, ok, PREFIX, section, uniq, waitFor } from './lib.mjs';

const REF = `${PREFIX}-mp`;
const DEV = `${REF}-dev`;
const as = (ref) => ({ headers: { 'x-hse-project': ref } });
const keysOf = async () => ({
  anon: (await dash('GET', '/api/settings', undefined, as(DEV))).json?.anonKey,
  service: (await dash('POST', '/api/settings/reveal-service-key', {}, as(DEV))).json?.serviceKey,
});
const call = (path, key, init = {}) =>
  fetch(`${env.url}/p/${DEV}${path}`, { ...init, headers: { apikey: key, authorization: `Bearer ${key}`, ...(init.headers ?? {}) } });
const restOk = async (key) => (await call('/rest/v1/', key)).status === 404; // "metadata disabled" = key accepted

export default async function () {
  section('Keys · new keys for one environment');
  const list = (await dash('GET', '/api/projects')).json?.projects ?? [];
  const envs = list.flatMap((p) => p.environments);
  if (!envs.some((e) => e.ref === DEV && e.status === 'ready')) {
    ok(false, 'needs the multiproject test project (run it first)');
    return;
  }
  const first = envs.find((e) => e.is_default);
  ok((await dash('POST', `/api/environments/${first.ref}/reset-keys`, { confirm: first.ref })).status === 400, "the first project's keys are in .env: refused here");
  ok((await dash('POST', `/api/environments/${DEV}/reset-keys`, { confirm: 'wrong' })).status === 400, 'needs its name typed');
  ok((await dash('POST', `/api/environments/${DEV}/reset-keys`, { confirm: DEV }, { cookie: null })).status === 401, 'needs signing in');

  const old = await keysOf();
  ok(old.anon && old.service && (await restOk(old.anon)), 'the current key works');

  // a function with a secret (encrypted at rest) and a signed-in user, made before the reset
  const fn = `${PREFIX}-keys-${uniq()}`.slice(0, 40);
  await dash('POST', '/api/functions', { name: fn, access: 'api_key' }, as(DEV));
  await dash('POST', `/api/functions/${fn}/deploy`, { source: `Deno.serve(() => Response.json({ t: Deno.env.get('API_TOKEN') ?? null }));` }, as(DEV));
  await dash('PUT', `/api/functions/${fn}/secrets`, { key: 'API_TOKEN', value: 'tok_keys' }, as(DEV));
  const email = `keys-${uniq()}@${'hse-test.invalid'}`;
  await call('/auth/v1/admin/users', old.service, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'Test-password-1', email_confirm: true }),
  });
  const signIn = await call('/auth/v1/token?grant_type=password', old.anon, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'Test-password-1' }),
  }).then((r) => r.json());
  ok(!!signIn.refresh_token, 'a user signed in before the reset');

  // loaded with the old keys (and its secrets) before the reset: the reset alone must switch it
  const before = await waitFor(async () => {
    const x = await call(`/functions/v1/${fn}`, old.anon);
    const j = x.ok ? await x.json() : null;
    return j?.t === 'tok_keys' ? j : null;
  }, 30_000);
  ok(!!before, 'a function runs with the old key');

  const r = await dash('POST', `/api/environments/${DEV}/reset-keys`, { confirm: DEV });
  ok(r.status === 200, `new keys made (${r.json?.error ?? 'ok'})`);
  const now = await keysOf();
  ok(now.anon && now.anon !== old.anon && now.service !== old.service, 'the dashboard shows the new keys');
  ok(!!(await dash('GET', '/api/projects')).json?.projects.flatMap((p) => p.environments).find((e) => e.ref === DEV)?.keys_reset_at, 'when it happened is shown');

  ok(await waitFor(async () => ((await call('/rest/v1/', old.anon)).status === 401 ? true : null), 30_000), 'old key refused by the API');
  ok(await restOk(now.anon), 'new key works');
  // every service reloads the environment list within ~15 s
  const switched = (path, oldKey, newKey) =>
    waitFor(async () => ((await call(path, oldKey)).status === 401 && (await call(path, newKey)).ok ? true : null), 30_000);
  ok(await switched('/storage/v1/bucket', old.service, now.service), 'storage: old service key refused, new one works');
  ok(await switched('/auth/v1/settings', old.anon, now.anon), 'auth: same');
  ok((await call('/rest/v1/', signIn.access_token)).status === 401, "a user's old access token is refused");
  const refreshed = await call('/auth/v1/token?grant_type=refresh_token', now.anon, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refresh_token: signIn.refresh_token }),
  }).then((x) => x.json());
  ok(!!refreshed.access_token && (await restOk(refreshed.access_token)), 'the user stays signed in (refresh gives a working token)');
  const out = await waitFor(async () => {
    const x = await call(`/functions/v1/${fn}`, now.anon);
    return x.ok ? x.json() : null;
  }, 30_000);
  ok(out?.t === 'tok_keys', `saved function secrets still readable (${JSON.stringify(out)})`);
  ok(await waitFor(async () => ((await call(`/functions/v1/${fn}`, old.anon)).status === 401 ? true : null), 30_000), 'functions: old key refused');
  ok((await dash('GET', '/api/activity', undefined, as(DEV))).json?.events?.some((e) => e.action === 'keys_reset'), 'in the activity log');
  await dash('DELETE', `/api/functions/${fn}`, undefined, as(DEV));
  // its test user (and any left by earlier runs)
  await dash('POST', '/api/sql', { query: "DELETE FROM auth.users WHERE email LIKE '%@hse-test.invalid'" }, as(DEV));
}
