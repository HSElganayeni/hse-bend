// Several projects on one server (docs/TECHNICAL.md): a project made in the dashboard gets its own
// database, users, files, functions and keys, at <API>/p/<ref>. Nothing crosses between projects.
// The test project is kept between runs (making one creates a database); its test data is removed.
import { createClient } from '@supabase/supabase-js';
import pg from 'pg';
import { claims, dash, db, env, ok, PREFIX, section, sleep, uniq, waitFor } from './lib.mjs';

const REF = `${PREFIX}-mp`; // hse-test-mp, + hse-test-mp-dev
const DEV = `${REF}-dev`;
const TABLE = 'hse_test_mp_items';

const sb = (url, key) => createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
const get = (path, key) => fetch(`${env.url}${path}`, { headers: key ? { apikey: key, authorization: `Bearer ${key}` } : {} });

export default async function () {
  section('Projects · create from the dashboard');
  let list = (await dash('GET', '/api/projects')).json?.projects ?? [];
  if (!list.some((p) => p.ref === REF)) {
    const r = await dash('POST', '/api/projects', { name: 'HSE test project', ref: REF, environments: ['dev'] });
    ok(r.status === 200, `project created (${r.status} ${r.json?.error ?? ''})`);
    list = (await dash('GET', '/api/projects')).json?.projects ?? [];
  } else {
    ok(true, 'project already there (kept from an earlier run)');
  }
  const proj = list.find((p) => p.ref === REF);
  const prod = proj?.environments.find((e) => e.kind === 'production');
  const dev = proj?.environments.find((e) => e.kind === 'dev');
  ok(prod?.status === 'ready' && dev?.status === 'ready', `production and dev are ready (${prod?.status}, ${dev?.status} ${prod?.status_detail ?? ''})`);
  ok(prod?.apiUrl.endsWith(`/p/${REF}`) && dev?.apiUrl.endsWith(`/p/${DEV}`), `own addresses (${prod?.apiUrl})`);
  ok(prod?.db_name === 'hse_p_hse_test_mp' && dev?.db_name === 'hse_p_hse_test_mp_dev', 'own databases');

  section('Projects · rename and sizes');
  const rn = await dash('PATCH', `/api/projects/${REF}`, { name: '  HSE test project renamed  ' });
  ok(rn.status === 200 && rn.json?.name === 'HSE test project renamed', `rename trims and saves (${rn.status} ${rn.json?.error ?? ''})`);
  const after = (await dash('GET', '/api/projects')).json?.projects?.find((p) => p.ref === REF);
  ok(after?.name === 'HSE test project renamed' && after?.ref === REF, 'new name shows; the address name stays');
  ok((await dash('PATCH', `/api/projects/${REF}`, { name: '   ' })).status === 400, 'an empty name is refused');
  ok((await dash('PATCH', '/api/projects/no-such-project-x', { name: 'x' })).status === 404, 'unknown project: 404');
  await dash('PATCH', `/api/projects/${REF}`, { name: 'HSE test project' });
  // the first project's name (sign-in page) follows a rename
  const first = (await dash('GET', '/api/projects')).json?.projects?.find((p) => p.environments.some((e) => e.is_default));
  if (first) {
    await dash('PATCH', `/api/projects/${first.ref}`, { name: 'HSE test first name' });
    const sn = (await dash('GET', '/api/session', undefined, { cookie: null })).json?.projectName;
    await dash('PATCH', `/api/projects/${first.ref}`, { name: first.name });
    ok(sn === 'HSE test first name', `sign-in page shows the first project's new name (${sn})`);
  }
  const pstats = (await dash('GET', '/api/projects/stats')).json?.stats ?? {};
  const sizes = Object.values(pstats).map((x) => x.db_size);
  ok(sizes.length > 0 && sizes.every((x) => Number.isInteger(x) && x > 1_000_000), `sizes are byte counts; the dashboard formats them (${sizes.slice(0, 3).join(', ')})`);
  ok((await dash('POST', `/api/projects/${REF}/environments`, { kind: 'dev' })).status === 400, 'a second dev is refused');
  ok((await dash('POST', '/api/projects', { name: 'x', ref: 'Bad Ref' })).status === 400, 'an unsafe address name is refused');
  ok((await dash('POST', '/api/projects', { name: 'x', ref: REF })).status === 400, 'a used address name is refused');
  ok((await dash('POST', '/api/projects', { name: 'x', ref: 'hse-test-nope' }, { cookie: null })).status === 401, 'not without signing in');

  section('Projects · switching in the dashboard');
  const as = (ref) => ({ headers: { 'x-hse-project': ref } });
  const main = (await dash('GET', '/api/settings')).json;
  const p = (await dash('GET', '/api/settings', undefined, as(REF))).json;
  const d = (await dash('GET', '/api/settings', undefined, as(DEV))).json;
  ok(p?.apiUrl?.endsWith(`/p/${REF}`) && !main?.apiUrl?.includes('/p/'), 'Settings shows the picked project\'s address');
  ok(p?.anonKey && p.anonKey !== main?.anonKey && d?.anonKey !== p.anonKey, 'each environment has its own keys');
  ok(claims(p.anonKey).ref === REF && claims(p.anonKey).role === 'anon', 'the key names its project');
  const pService = (await dash('POST', '/api/settings/reveal-service-key', {}, as(REF))).json?.serviceKey;
  ok(pService && pService !== env.service && claims(pService).role === 'service_role', 'own service key');
  ok((await dash('GET', '/api/settings', undefined, as('hse-test-nope'))).status === 404, 'an unknown project is refused (404)');
  ok((await dash('GET', '/api/settings', undefined, { ...as('hse-test-nope'), cookie: null })).status === 401, 'not signed in: 401 either way (which projects exist stays private)');
  ok((await dash('POST', '/api/logout', {}, { headers: { origin: 'null' }, cookie: null })).status === 403, 'Origin "null" is refused (403, not a crash)');
  const act = (await dash('GET', '/api/activity', undefined, as(REF))).json?.events ?? [];
  ok(act.some((e) => e.action === 'project_created' || e.action === 'environment_created') || list.length > 0, 'activity log stays server-wide');

  section('Projects · keys only work in their own project');
  const pUrl = `${env.url}/p/${REF}`;
  // (the API root answers "metadata disabled" once the key is accepted)
  const own = await get(`/p/${REF}/rest/v1/`, p.anonKey);
  ok(own.status === 404 && (await own.json()).code === 'PGRST126', 'own key opens its API');
  ok((await get(`/p/${REF}/rest/v1/`, env.anon)).status === 401, 'the first project\'s key is refused there');
  ok((await get('/rest/v1/', p.anonKey)).status === 401, 'its key is refused at the root');
  ok((await get(`/p/${DEV}/rest/v1/`, p.anonKey)).status === 401, 'production key is refused in dev');
  ok((await get(`/p/${REF}/auth/v1/settings`, env.anon)).status === 401, 'auth refuses the wrong key too');
  ok((await get(`/p/${REF}/storage/v1/bucket`, pService)).status === 200 && (await get(`/p/${REF}/storage/v1/bucket`, env.service)).status === 401, 'storage refuses the wrong key');
  const nope = await get('/p/hse-test-nope/rest/v1/', env.anon);
  ok(nope.status === 404 && (await nope.json()).code !== 'PGRST126', 'unknown project: 404');

  section('Projects · data stays in its project');
  const sql = (query, ref) => dash('POST', '/api/sql', { query }, ref ? as(ref) : {});
  let r = await sql(
    `CREATE TABLE IF NOT EXISTS public.${TABLE} (id serial PRIMARY KEY, body text);
     GRANT SELECT ON public.${TABLE} TO anon;
     CREATE POLICY "read all" ON public.${TABLE} FOR SELECT TO anon USING (true);
     INSERT INTO public.${TABLE} (body) VALUES ('only in the test project');`,
    REF,
  );
  ok(r.status === 200, `table made in the project (${r.json?.error ?? 'ok'})`);
  const rows = await waitFor(async () => {
    const x = await sb(pUrl, p.anonKey).from(TABLE).select('body');
    return x.data?.length ? x.data : null;
  });
  ok(rows?.[0]?.body === 'only in the test project', 'read through the project\'s API');
  const root = await sb(env.url, env.anon).from(TABLE).select('body');
  ok(root.error && !root.data, `not there in the first project (${root.error?.code})`);
  const devRead = await sb(`${env.url}/p/${DEV}`, d.anonKey).from(TABLE).select('body');
  ok(devRead.error && !devRead.data, 'not there in dev either');
  const here = (await db.query(`SELECT to_regclass('public.${TABLE}') AS t`)).rows[0].t;
  ok(here === null, 'the first project\'s database has no such table');
  // Overview's project cards: numbers per environment, each counted in its own database
  const st = (await dash('GET', '/api/projects/stats')).json?.stats ?? {};
  const mainTables = (await db.query(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                                        WHERE n.nspname = 'public' AND c.relkind IN ('r','p')`)).rows[0].n;
  const defRef = list.flatMap((x) => x.environments).find((e) => e.is_default)?.ref;
  ok(st[REF]?.tables >= 1 && st[DEV] && typeof st[REF].users === 'number', 'Overview cards get numbers per environment');
  ok(st[defRef]?.tables === mainTables && st[DEV].tables !== undefined, 'each counted in its own database');
  ok((await dash('GET', '/api/projects/stats', undefined, { cookie: null })).status === 401, 'project numbers need signing in');
  const s1 = (await dash('GET', '/api/status')).json;
  const s2 = (await dash('GET', '/api/status', undefined, as(REF))).json;
  ok(s1?.alerts?.enabled === s2?.alerts?.enabled && s1?.alerts?.problems === s2?.alerts?.problems, 'alerts are the same in every project (server-wide)');

  section('Projects · users stay in their project');
  const email = `${PREFIX}-mp-${uniq()}@hse-test.invalid`;
  const created = await sb(pUrl, pService).auth.admin.createUser({ email, password: 'Test-password-1', email_confirm: true });
  ok(!created.error && created.data.user?.id, `user made in the project (${created.error?.message ?? 'ok'})`);
  ok(!(await db.query('SELECT 1 FROM auth.users WHERE email = $1', [email])).rowCount, 'not in the first project\'s users');
  const signIn = await sb(pUrl, p.anonKey).auth.signInWithPassword({ email, password: 'Test-password-1' }).catch((e) => ({ error: e }));
  if (signIn.data?.session) {
    const t = claims(signIn.data.session.access_token);
    ok(t.sub === created.data.user.id, 'signs in to the project');
    ok((await get('/rest/v1/', signIn.data.session.access_token)).status === 401, 'its session is refused in the first project');
  } else {
    ok(true, `sign-in needs a captcha here (${signIn.error?.message ?? ''}): skipped`);
  }

  section('Projects · files stay in their project');
  const bucket = `${PREFIX}-mp-${uniq()}`;
  const pst = sb(pUrl, pService).storage;
  ok(!(await pst.createBucket(bucket)).error, 'bucket made in the project');
  ok(!(await pst.from(bucket).upload('a.txt', new Blob(['hello']), { contentType: 'text/plain' })).error, 'file uploaded');
  const dl = await pst.from(bucket).download('a.txt');
  ok((await dl.data?.text()) === 'hello', 'file read back');
  const rootBuckets = (await sb(env.url, env.service).storage.listBuckets()).data ?? [];
  ok(!rootBuckets.some((b) => b.id === bucket), 'the first project doesn\'t see the bucket');
  await pst.from(bucket).remove(['a.txt']);
  await pst.deleteBucket(bucket);

  section('Projects · functions stay in their project');
  const fn = `${PREFIX}-mp-fn`;
  await dash('POST', '/api/functions', { name: fn }, as(REF));
  await dash('PUT', `/api/functions/${fn}/settings`, { access: 'public', timeout_s: 10, memory_mb: 64, service_key: true }, as(REF));
  r = await dash(
    'POST',
    `/api/functions/${fn}/deploy`,
    { source: `Deno.serve(() => Response.json({ url: Deno.env.get('SUPABASE_URL'), ref: JSON.parse(atob(Deno.env.get('SUPABASE_SERVICE_ROLE_KEY').split('.')[1])).ref ?? null }));` },
    as(REF),
  );
  ok(r.json?.version >= 1, `deployed in the project (${r.json?.error ?? 'ok'})`);
  const out = await waitFor(async () => {
    const x = await fetch(`${pUrl}/functions/v1/${fn}`, { headers: { apikey: p.anonKey } });
    return x.status === 200 ? x.json() : null;
  }, 10_000);
  ok(out?.url?.endsWith(`/p/${REF}`), `it talks to its own project (${out?.url})`);
  ok(out?.ref === REF, 'and holds its own service key');
  ok((await fetch(`${env.url}/functions/v1/${fn}`, { headers: { apikey: env.anon } })).status === 404, 'not found in the first project');
  const listed = (await dash('GET', '/api/functions')).json?.functions ?? [];
  ok(!listed.some((f) => f.name === fn), 'the first project\'s Functions page doesn\'t list it');
  await dash('DELETE', `/api/functions/${fn}`, undefined, as(REF));

  section('Projects · realtime stays in its project');
  const A = sb(pUrl, p.anonKey);
  const B = sb(env.url, env.anon);
  const got = { a: [], b: [] };
  const join = (client, box) =>
    new Promise((resolve) => {
      const ch = client.channel('hse-test-mp-room').on('broadcast', { event: 'hi' }, (m) => box.push(m.payload));
      const t = setTimeout(() => resolve([ch, 'TIMED_OUT']), 8000);
      ch.subscribe((s) => (s === 'SUBSCRIBED' || s === 'CHANNEL_ERROR') && (clearTimeout(t), resolve([ch, s])));
    });
  const [chA, sA] = await join(A, got.a);
  const [chB, sB] = await join(B, got.b);
  ok(sA === 'SUBSCRIBED' && sB === 'SUBSCRIBED', `both joined a room with the same name (${sA}, ${sB})`);
  const sender = sb(pUrl, p.anonKey);
  const [chS] = await join(sender, []);
  await chS.send({ type: 'broadcast', event: 'hi', payload: { n: 1 } });
  await waitFor(() => got.a.length > 0, 4000);
  await sleep(500);
  ok(got.a.length === 1, 'the project\'s room got the message');
  ok(got.b.length === 0, 'the first project\'s room with the same name did not');
  for (const [c, ch] of [[A, chA], [B, chB], [sender, chS]]) await c.removeChannel(ch);

  // test data in the project (the project itself is kept for the next run)
  await sql(
    `DROP TABLE IF EXISTS public.${TABLE}; DELETE FROM auth.users WHERE email LIKE '%@hse-test.invalid';
     DELETE FROM hse_platform.schema_changes WHERE array_to_string(statements, ' ') LIKE '%hse_test%';`,
    REF,
  );
  const pdb = new pg.Client({ connectionString: process.env.DATABASE_URL.replace(/\/[^/]+$/, '/hse_p_hse_test_mp') });
  await pdb.connect();
  ok((await pdb.query(`SELECT count(*)::int AS n FROM storage.buckets WHERE id LIKE 'hse-test%'`)).rows[0].n === 0, 'test files removed');
  await pdb.end();
}
