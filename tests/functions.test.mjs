// Functions: deploy checks, access modes, versions, secrets, settings, logs, isolation, limits.
import { client, dash, env, makeUser, ok, paced, PREFIX, section, sleep, uniq, waitFor } from './lib.mjs';

const TS = (msg) => `import { createClient } from 'npm:@supabase/supabase-js@2';
interface Body { name?: string }
enum Mood { Happy = 'happy' }
Deno.serve(async (req: Request): Promise<Response> => {
  const b: Body = await req.json().catch(() => ({}));
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: req.headers.get('Authorization')! } } });
  const { data } = await sb.auth.getUser();
  console.log('called by', data.user?.email ?? 'nobody');
  return Response.json({ msg: '${msg}', hi: b.name ?? null, user: data.user?.email ?? null, mood: Mood.Happy, token: Deno.env.get('API_TOKEN') ?? null, sk: !!Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') });
});`;

const SNOOP = `import fs from 'node:fs';
Deno.serve(async () => {
  const out = {};
  const tries = {
    otherFunction: () => fs.readdirSync('/data/functions'),
    logs: () => fs.readdirSync('/data/logs'),
    runtimeCode: () => fs.readFileSync('/app/dist/config.js', 'utf8'),
    etc: () => fs.readFileSync('/etc/passwd', 'utf8'),
    write: () => fs.writeFileSync('/tmp/x', 'x'),
    program: () => process.binding('spawn_sync'),
    evalCode: () => eval('2'),
  };
  for (const [k, f] of Object.entries(tries)) { try { f(); out[k] = 'ALLOWED'; } catch { out[k] = 'blocked'; } }
  out.otherSecret = Deno.env.get('API_TOKEN') ?? null;
  out.database = await fetch('http://db:5432').then(() => 'reachable', () => 'blocked');
  return Response.json(out);
});`;

export default async function () {
  const name = `${PREFIX}-greet-${uniq()}`;
  const call = (n, init = {}) => paced(`${env.url}/functions/v1/${n}`, init).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));

  section('Functions · create and deploy');
  let r = await dash('POST', '/api/functions', { name });
  ok(r.status === 200, 'created');
  ok((await dash('POST', '/api/functions', { name: 'Bad Name' })).status === 400, 'invalid name refused');
  r = await dash('POST', `/api/functions/${name}/deploy`, { source: TS('v1') });
  ok(r.json?.version === 1, 'TypeScript deployed as v1');
  r = await dash('POST', `/api/functions/${name}/deploy`, { source: 'Deno.serve(async (req) => { return new Response("x" ' });
  ok(r.status === 400, `broken code refused: ${r.json?.error?.split('\n')[0]}`);
  r = await dash('POST', `/api/functions/${name}/deploy`, { source: 'let a = 1; let a = 2; Deno.serve(() => new Response("x"));' });
  ok(r.status === 400 && /already been declared/.test(r.json?.error), 'Node syntax check catches the rest');
  r = await dash('POST', `/api/functions/${name}/deploy`, { source: "import x from 'lodash';\nDeno.serve(() => new Response('x'));" });
  ok(r.status === 400 && /lodash/.test(r.json?.error), 'unavailable import refused');
  r = await dash('POST', `/api/functions/${name}/deploy`, { source: 'const x = 1;' });
  ok(r.status === 400 && /handler/i.test(r.json?.error), 'missing handler refused');
  r = await dash('GET', `/api/functions/${name}`);
  ok(r.json?.versions.length === 1, 'refused code never became a version');

  section('Functions · who can call (default: signed-in)');
  const u = await makeUser('fn');
  const user = client();
  await user.auth.signInWithPassword({ email: u.email, password: u.password });
  let inv = await waitFor(async () => {
    const x = await user.functions.invoke(name, { body: { name: 'Sam' } });
    return x.data ? x : null;
  });
  ok(inv?.data?.msg === 'v1' && inv.data.user === u.email && inv.data.mood === 'happy', 'signed-in user → works (and acts as that user)');
  inv = await client().functions.invoke(name, { body: {} });
  ok(inv.error?.context?.status === 401, 'not signed in → 401');
  ok((await call(name)).status === 401, 'no key → 401');

  section('Functions · versions');
  r = await dash('POST', `/api/functions/${name}/deploy`, { source: TS('v2') });
  inv = await waitFor(async () => {
    const x = await user.functions.invoke(name, { body: {} });
    return x.data?.msg === 'v2' ? x : null;
  });
  ok(inv?.data?.msg === 'v2', 'v2 live within seconds');
  await dash('POST', `/api/functions/${name}/activate`, { version: 1 });
  inv = await waitFor(async () => {
    const x = await user.functions.invoke(name, { body: {} });
    return x.data?.msg === 'v1' ? x : null;
  });
  ok(inv?.data?.msg === 'v1', 'rolled back to v1');
  await dash('POST', `/api/functions/${name}/activate`, { version: 2 });

  section('Functions · secrets and settings');
  ok((await dash('PUT', `/api/functions/${name}/secrets`, { key: 'API_TOKEN', value: 'tok_123' })).status === 200, 'secret saved');
  ok((await dash('PUT', `/api/functions/${name}/secrets`, { key: 'SUPABASE_URL', value: 'x' })).status === 400, 'reserved secret name refused');
  inv = await waitFor(async () => {
    const x = await user.functions.invoke(name, { body: {} });
    return x.data?.token === 'tok_123' ? x : null;
  });
  ok(inv?.data?.token === 'tok_123', 'function reads its secret');
  r = await dash('GET', `/api/functions/${name}`);
  ok(!r.text.includes('tok_123'), 'secret value never sent to the browser');
  await dash('PUT', `/api/functions/${name}/settings`, { access: 'public', timeout_s: 30, memory_mb: 128, service_key: false });
  const pub = await waitFor(async () => {
    const x = await call(name, { method: 'POST', body: '{}' });
    return x.status === 200 && x.json.sk === false ? x : null;
  });
  ok(!!pub, 'public: works without a key; service key removed');
  ok((await dash('PUT', `/api/functions/${name}/settings`, { access: 'everyone', timeout_s: 30, memory_mb: 128, service_key: false })).status === 400, 'invalid setting refused');
  await dash('PUT', `/api/functions/${name}/settings`, { access: 'signed_in', timeout_s: 30, memory_mb: 128, service_key: true });

  section('Functions · test button and logs');
  r = await dash('POST', `/api/functions/${name}/test`, { method: 'POST', as: 'service', body: '{"name":"T"}' });
  ok(r.json?.status === 200 && JSON.parse(r.json.body).hi === 'T', 'test call from the dashboard');
  r = await dash('GET', `/api/functions/${name}/logs?limit=50`);
  ok(r.json?.logs.some((l) => /called by/.test(l.msg ?? '')) && r.json.logs.some((l) => l.kind === 'request'), 'logs show calls and console.log');

  section('Functions · signed out → refused');
  const token = (await user.auth.getSession()).data.session.access_token;
  await user.auth.signOut();
  await sleep(16_000); // the session check is cached for 15 s
  const after = await call(name, { method: 'POST', headers: { apikey: env.anon, authorization: `Bearer ${token}` }, body: '{}' });
  ok(after.status === 401, `old token after sign-out → ${after.status}`);

  section('Functions · isolation and limits');
  const snoop = `${PREFIX}-snoop-${uniq()}`;
  await dash('POST', '/api/functions', { name: snoop });
  await dash('PUT', `/api/functions/${snoop}/settings`, { access: 'public', timeout_s: 10, memory_mb: 64, service_key: false });
  await dash('POST', `/api/functions/${snoop}/deploy`, { source: SNOOP });
  const s = await waitFor(async () => {
    const x = await call(snoop);
    return x.status === 200 ? x : null;
  });
  const blocked = s && Object.entries(s.json).filter(([k]) => k !== 'otherSecret' && k !== 'database').every(([, v]) => v === 'blocked');
  ok(blocked, `can't read other code, logs, runtime, system files; can't write, run programs or eval (${JSON.stringify(s?.json)})`);
  ok(s?.json.otherSecret === null, "can't see another function's secrets");
  ok(s?.json.database === 'blocked', "can't reach the database");

  const slow = `${PREFIX}-slow-${uniq()}`;
  await dash('POST', '/api/functions', { name: slow });
  await dash('PUT', `/api/functions/${slow}/settings`, { access: 'public', timeout_s: 2, memory_mb: 48, service_key: false });
  await dash('POST', `/api/functions/${slow}/deploy`, {
    source: `Deno.serve(async (req) => {
      if (new URL(req.url).pathname.endsWith('/hog')) { const a = []; while (true) a.push(new Array(1e6).fill(Math.random())); }
      if (new URL(req.url).pathname.endsWith('/wait')) { await new Promise(r => setTimeout(r, 1000)); return Response.json({ pid: process.pid }); }
      await new Promise(r => setTimeout(r, 5000)); return new Response('late');
    });`,
  });
  await waitFor(async () => (await call(`${slow}/wait`)).status === 200);
  ok((await call(slow)).status === 504, 'too slow → stopped (504)');
  ok((await call(`${slow}/hog`)).status === 546, 'too much memory → stopped (546)');
  const t0 = Date.now();
  const many = await Promise.all(Array.from({ length: 10 }, () => fetch(`${env.url}/functions/v1/${slow}/wait`).then((x) => x.json())));
  const pids = new Set(many.map((x) => x.pid));
  ok(many.every((x) => x.pid) && pids.size <= 4, `10 calls at once: all answered by ${pids.size} processes (max 4) in ${Date.now() - t0} ms`);

  section('Functions · offline and delete');
  await dash('POST', `/api/functions/${slow}/undeploy`);
  ok(await waitFor(async () => (await call(`${slow}/wait`)).status === 404), 'taken offline → 404');
  ok((await dash('DELETE', `/api/functions/${slow}`)).status === 200, 'deleted');
}
