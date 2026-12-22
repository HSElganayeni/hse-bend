// Import from Supabase (docs/TECHNICAL.md): a small fake Supabase (a database shaped like one, and a
// file server answering like its storage API) is copied into a new project, then used like an app would.
// Makes a throwaway database and project and deletes them at the end.
import http from 'node:http';
import { hostname } from 'node:os';
import pg from 'pg';
import { dash, db, env, ok, PREFIX, section, waitFor } from './lib.mjs';

const SRC_DB = 'hsetest_supabase';
const REF = `${PREFIX}-supa`;
const KEY = 'fake-service-key-123';
const PASSWORD = 'Supa-password-1';
const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const PHONE = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'sbp_faketoken1234567890abc';
const bytes = Buffer.from(Array.from({ length: 200_000 }, (_, i) => (i * 7) % 256));
const FILES = { [`${ALICE}/photo one.bin`]: bytes, 'ملف/notes.txt': Buffer.from('hello') };

const SOURCE = `
CREATE SCHEMA extensions; CREATE EXTENSION "uuid-ossp" WITH SCHEMA extensions; CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
GRANT USAGE ON SCHEMA public, extensions TO anon, authenticated, service_role;
CREATE SCHEMA auth; GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
CREATE TABLE auth.users (id uuid PRIMARY KEY, email text, encrypted_password text, email_confirmed_at timestamptz, raw_app_meta_data jsonb,
  raw_user_meta_data jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), deleted_at timestamptz, phone text);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE TABLE auth.identities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, provider text, provider_id text, identity_data jsonb);
CREATE TABLE auth.mfa_factors (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, factor_type text, status text, friendly_name text, secret text);
INSERT INTO auth.users (id, email, encrypted_password, email_confirmed_at, raw_user_meta_data) VALUES
  ('${ALICE}', 'hse-test-supa-alice@hse-test.invalid', extensions.crypt('${PASSWORD}', extensions.gen_salt('bf', 10)), now(), '{"name":"أليس"}'),
  ('${BOB}', 'hse-test-supa-bob@hse-test.invalid', NULL, now(), '{}');
INSERT INTO auth.users (id, phone) VALUES ('${PHONE}', '+10000000000');
INSERT INTO auth.identities (user_id, provider, provider_id, identity_data) VALUES ('${BOB}', 'google', 'g-123', '{"sub":"g-123"}');
INSERT INTO auth.mfa_factors (user_id, factor_type, status, secret) VALUES ('${BOB}', 'totp', 'verified', 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP');

CREATE TYPE public.mood AS ENUM ('good', 'bad');
CREATE TABLE public.profiles (id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE, email text);
INSERT INTO public.profiles SELECT id, email FROM auth.users WHERE email IS NOT NULL;
CREATE TABLE public.items (id serial PRIMARY KEY, owner uuid REFERENCES auth.users(id), title text, mood public.mood DEFAULT 'good', uid uuid DEFAULT extensions.uuid_generate_v4());
INSERT INTO public.items (owner, title) VALUES ('${ALICE}', E'line one\\nline \\\\. two\\t اثنان'), ('${BOB}', 'bob''s'), ('${ALICE}', 'GRANT ALL ON x TO nobody;');
ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own rows" ON public.items FOR SELECT TO authenticated USING (owner = auth.uid());
GRANT ALL ON public.items TO authenticated, service_role; GRANT ALL ON SEQUENCE public.items_id_seq TO authenticated, service_role;
CREATE TABLE public.notes (id int PRIMARY KEY, body text); INSERT INTO public.notes VALUES (1, 'open');
GRANT SELECT ON public.notes TO anon; GRANT ALL ON public.notes TO service_role;
CREATE TABLE public.private_stuff (id int); GRANT ALL ON public.private_stuff TO service_role;
CREATE POLICY "test" ON public.private_stuff USING (true) WITH CHECK (true);
GRANT ALL ON public.profiles TO anon; CREATE POLICY "test" ON public.profiles USING (true) WITH CHECK (true);
CREATE VIEW public.item_titles AS SELECT id, title FROM public.items; GRANT SELECT ON public.item_titles TO authenticated;
CREATE FUNCTION public.handle_new_user() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN INSERT INTO public.profiles (id, email) VALUES (new.id, new.email); RETURN new; END $$;
CREATE FUNCTION public.count_users() RETURNS bigint LANGUAGE sql SECURITY DEFINER AS $$ SELECT count(*) FROM auth.users $$;
CREATE TRIGGER on_auth_user_created AFTER INSERT ON auth.users FOR EACH ROW EXECUTE FUNCTION public.handle_new_user();
CREATE SCHEMA billing; CREATE TABLE billing.plans (name text PRIMARY KEY); INSERT INTO billing.plans VALUES ('free'), ('pro');
CREATE SCHEMA supabase_functions;
CREATE FUNCTION supabase_functions.http_request() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN new; END $$;
CREATE TRIGGER wh_items AFTER INSERT OR UPDATE ON public.items FOR EACH ROW EXECUTE FUNCTION supabase_functions.http_request('https://x.supabase.co/functions/v1/hook-fn', 'POST', '{"Content-type":"application/json","Authorization":"Bearer abc","x-extra":"1"}', '{}', '2000');
CREATE TRIGGER wh_ext AFTER DELETE ON public.notes FOR EACH ROW EXECUTE FUNCTION supabase_functions.http_request('https://hooks.example.com/x', 'POST', '{}', '{}', '1000');
CREATE TRIGGER wh_ext AFTER INSERT ON public.items FOR EACH ROW EXECUTE FUNCTION supabase_functions.http_request('https://hooks.example.com/y', 'POST', '{}', '{}', '1000');
ALTER TABLE public.items DISABLE TRIGGER wh_ext;
CREATE TRIGGER wh_before BEFORE INSERT ON public.notes FOR EACH ROW EXECUTE FUNCTION supabase_functions.http_request('https://hooks.example.com/z', 'POST', '{}', '{}', '1000');
CREATE EXTENSION file_fdw WITH SCHEMA supabase_functions; CREATE SERVER far FOREIGN DATA WRAPPER file_fdw;
CREATE TABLE public.uncountable (id int); ALTER TABLE public.uncountable ENABLE ROW LEVEL SECURITY;
CREATE FOREIGN TABLE supabase_functions.far_part () INHERITS (public.uncountable) SERVER far OPTIONS (filename '/does/not/exist');
CREATE SCHEMA cron;
CREATE TABLE cron.job (jobid serial, jobname text, schedule text, command text, active boolean);
INSERT INTO cron.job (jobname, schedule, command, active) VALUES
  ('nightly-clean', '0 3 * * *', 'DELETE FROM public.notes WHERE id < 0', true),
  ('ping', '*/5 * * * *', $$select net.http_post(url:='https://hooks.example.com/ping', body:='{}'::jsonb)$$, true),
  ('secs', '10 seconds', 'select 1', true),
  ('تنظيف', '0 4 * * *', 'select 1', true),
  ('تقرير', '0 5 * * *', 'select 2', true);
CREATE PUBLICATION supabase_realtime FOR TABLE public.items;

CREATE SCHEMA storage;
CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid, owner_id text, metadata jsonb);
CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $$ SELECT (string_to_array(name, '/'))[1 : array_length(string_to_array(name, '/'), 1) - 1] $$;
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own folder" ON storage.objects FOR SELECT TO authenticated USING (bucket_id = 'docs' AND (storage.foldername(name))[1] = auth.uid()::text);
INSERT INTO storage.buckets VALUES ('docs', 'docs', false, NULL, NULL);
`;

const as = (ref) => ({ headers: { 'x-hse-project': ref } });
const sql = async (query) => (await dash('POST', '/api/sql', { query }, as(REF))).json;
const rows = async (query) => {
  const r = await sql(query);
  return r?.results?.at(-1)?.rows ?? r?.rows ?? [];
};

async function drop() {
  const list = (await dash('GET', '/api/projects')).json?.projects ?? [];
  if (list.some((p) => p.ref === REF)) {
    await dash('POST', `/api/projects/${REF}/archive`);
    await dash('DELETE', `/api/projects/${REF}`, { confirm: REF });
  }
  for (const ref of [REF, `${PREFIX}-supa-mid`])
    if (list.some((p) => p.ref === ref) && ref !== REF) {
      await dash('POST', `/api/projects/${ref}/archive`);
      await dash('DELETE', `/api/projects/${ref}`, { confirm: ref });
    }
  await db.query(`DROP DATABASE IF EXISTS ${SRC_DB} WITH (FORCE)`);
}

export default async function () {
  section('Supabase import · a fake Supabase');
  await drop();
  await db.query(`CREATE DATABASE ${SRC_DB} TEMPLATE template0`);
  const u = new URL(process.env.DATABASE_URL);
  u.pathname = `/${SRC_DB}`;
  const src = new pg.Client({ connectionString: u.toString() });
  await src.connect();
  await src.query(SOURCE);
  for (const name of Object.keys(FILES))
    await src.query('INSERT INTO storage.objects (bucket_id, name, owner, metadata) VALUES ($1, $2, $3, $4)', [
      'docs', name, name.startsWith(ALICE) ? ALICE : null, { size: FILES[name].length },
    ]);
  ok(true, 'made');

  const FNS = [
    { slug: 'hook-fn', status: 'ACTIVE', verify_jwt: false, entrypoint_path: 'index.ts', files: { 'index.ts': `Deno.serve(() => Response.json({ secret: Deno.env.get('MY_SECRET') ?? null, text: 'é✓', newer: JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS')).default === Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') && JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS')).default === Deno.env.get('SUPABASE_ANON_KEY') && !!Deno.env.get('SUPABASE_PUBLISHABLE_KEY') }));` } },
    { slug: 'needs-lib', status: 'ACTIVE', verify_jwt: true, entrypoint_path: 'index.ts', files: { 'index.ts': `import Stripe from 'npm:stripe';\nDeno.serve(() => new Response('x'));` } },
    { slug: 'packed', status: 'ACTIVE', verify_jwt: true, entrypoint_path: 'index.ts', packed: true },
    { slug: 'SendEmail', status: 'ACTIVE', verify_jwt: false, entrypoint_path: 'index.ts', files: { 'index.ts': `Deno.serve(() => new Response('sent'));` } },
    { slug: 'gone', status: 'REMOVED' },
  ];
  const AUTH = {
    site_url: 'https://app.example.com', uri_allow_list: 'https://*-team.example.com/**,http://localhost:3000/**,https://app.example.com/**', mailer_autoconfirm: false, disable_signup: false,
    password_min_length: 10, mailer_otp_exp: 1800, smtp_host: 'smtp.example.com', smtp_port: '587', smtp_user: 'mailer', smtp_pass: '', smtp_admin_email: 'noreply@example.com', smtp_sender_name: 'Shop',
    external_google_enabled: true, external_google_client_id: 'web123.apps.googleusercontent.com,ios456.apps.googleusercontent.com', external_google_secret: '',
    mailer_templates_recovery_content: '<p>Reset: {{ .ConfirmationURL }}</p>', mailer_subjects_recovery: 'Reset it',
  };
  const mgmt = (req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    const path = req.url.replace('/v1/projects/internal', '');
    const send = (o) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(o));
    if (path === '/functions') return send(FNS.map(({ files, packed, ...f }) => f));
    if (path === '/secrets') return send([{ name: 'MY_SECRET', value: 's3cret' }, { name: 'HIDDEN', value: 'a'.repeat(64) }, { name: 'SUPABASE_URL', value: 'x' }, { name: 'stripe_key', value: 'low' }]);
    if (path === '/config/auth') return send(AUTH);
    const m = /^\/functions\/([^/]+)\/body$/.exec(path);
    const f = m && FNS.find((x) => x.slug === m[1]);
    if (!f) return res.writeHead(404).end();
    // like the real one: packed unless asked for multipart; the paths are in a header of their own
    if (f.packed || req.headers.accept !== 'multipart/form-data') return res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(Buffer.from('EZBR\0\0packed'));
    const B = 'xXboundaryXx';
    const part = (head, body) => `--${B}\r\n${head}\r\n\r\n${body}\r\n`;
    const all = part('Content-Disposition: form-data; name="metadata"', JSON.stringify({ deno2_entrypoint_path: `file:///tmp/fn/source/${f.entrypoint_path}` })) +
      Object.entries(f.files).map(([n, body]) => part(`Content-Disposition: form-data; name="file"\r\nSupabase-Path: source/${n}`, body)).join('') + `--${B}--\r\n`;
    res.writeHead(200, { 'content-type': `multipart/form-data; boundary=${B}` }).end(all);
  };
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/v1/')) return mgmt(req, res);
    if (req.headers.apikey !== KEY) return res.writeHead(401).end();
    if (req.url === '/storage/v1/bucket') return res.writeHead(200).end('[]');
    const body = FILES[decodeURIComponent(req.url.replace('/storage/v1/object/docs/', ''))];
    if (!body) return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/x-test', 'content-length': body.length }).end(body);
  });
  await new Promise((r) => server.listen(0, '0.0.0.0', r));
  // links kept in rows: public files (switched), a signed one (named), and a trigger that must not run for this
  const old = `http://${hostname()}:${server.address().port}`;
  await src.query(`CREATE TABLE public.pics (id int PRIMARY KEY, url text, info jsonb, list text[], touched int DEFAULT 0);
    ALTER TABLE public.pics ENABLE ROW LEVEL SECURITY;
    INSERT INTO public.pics VALUES (1, '${old}/storage/v1/object/public/docs/a b.png', '{"img":"${old}/storage/v1/object/public/docs/x.png","n":1}', ARRAY['${old}/storage/v1/object/public/docs/1.png','other']),
      (2, 'https://elsewhere.example.com/storage/v1/object/public/docs/a.png', NULL, NULL), (3, '${old}/storage/v1/object/sign/docs/a.png?token=x', NULL, NULL);
    CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN new.touched := old.touched + 1; RETURN new; END $$;
    CREATE TRIGGER touch BEFORE UPDATE ON public.pics FOR EACH ROW EXECUTE FUNCTION public.touch();
    CREATE FUNCTION public.old_link() RETURNS text LANGUAGE sql AS $$ SELECT '${old}/x' $$;`);
  const source = {
    dbUrl: `postgresql://${u.username}:${decodeURIComponent(u.password)}@${u.host}/${SRC_DB}?sslmode=disable`,
    projectUrl: `http://${hostname()}:${server.address().port}`,
    serviceKey: KEY,
    accessToken: TOKEN,
  };

  try {
    section('Supabase import · check');
    ok((await dash('POST', '/api/projects/supabase/check', source, { cookie: null })).status === 401, 'needs signing in');
    ok((await dash('POST', '/api/projects/supabase/check', { dbUrl: 'nonsense' })).status === 400, 'a wrong address is explained');
    let r = await dash('POST', '/api/projects/supabase/check', { ...source, dbUrl: source.dbUrl.replace(/:[^:@]+@/, ':wrong-secret-pw@') });
    ok(r.status === 400 && !JSON.stringify(r.json).includes('wrong-secret-pw'), 'a wrong password: refused, and not repeated back');
    ok((await dash('POST', '/api/projects/supabase/check', { ...source, serviceKey: 'nope' })).status === 400, 'a wrong service key is refused');
    r = await dash('POST', '/api/projects/supabase/check', { ...source, accessToken: 'sbp_wrongtoken0000000000000' });
    ok(r.status === 400 && !JSON.stringify(r.json).includes('sbp_wrongtoken'), `a wrong access token is refused (${r.json?.error})`);
    r = await dash('POST', '/api/projects/supabase/check', source);
    ok(r.status === 200 && r.json.tables === 7 && r.json.users === 3 && r.json.usersWithoutEmail === 1 && r.json.files === 2, `found tables, users and files (${r.json?.error ?? JSON.stringify(r.json)})`);
    ok(r.json?.functions === 4 && r.json?.webhooks === 3 && r.json?.jobs === 5, 'and Edge Functions, webhooks and scheduled jobs');

    section('Supabase import · import');
    r = await dash('POST', '/api/projects/supabase/import', { ...source, name: 'HSE test supabase', ref: REF });
    ok(r.status === 200, `started (${r.json?.error ?? 'ok'})`);
    const second = await dash('POST', '/api/projects/supabase/import', { ...source, name: 'HSE test supabase 2', ref: `${REF}2` });
    ok(second.status === 400 && /Another import/.test(second.json?.error), 'a second import at the same time is refused');
    ok((await dash('POST', '/api/projects', { name: 'HSE test meanwhile', ref: `${PREFIX}-supa-mid` })).status === 200, 'other projects can be made meanwhile');
    let job;
    await waitFor(async () => {
      job = (await dash('GET', `/api/projects/supabase/import/${REF}`)).json;
      return job?.state !== 'running';
    }, 240_000);
    ok(job?.state === 'done', `finished (${job?.error ?? job?.state})`);
    for (const w of job?.warnings ?? []) console.log(`      · ${w}`);
    if (job?.state !== 'done') return;
    ok(job.result.users === 2 && job.result.tables === 7 && job.result.files === 2 && job.result.functions === 3 && job.result.webhooks === 3 && job.result.jobs === 4, `counts (${JSON.stringify(job.result)})`);
    const uncounted = job.warnings.filter((w) => /could not be checked/.test(w));
    ok(uncounted.length === 1 && uncounted[0].startsWith('Table public.uncountable '), 'a table that can\'t be counted: said so, and the import goes on');
    ok(!job.warnings.some((w) => !uncounted.includes(w) && /rows in the source|could not be|ERROR/.test(w)), 'nothing failed or went missing');
    const wide = job.warnings.find((w) => w.startsWith('OPEN TO EVERYONE'));
    ok(wide?.includes('public.profiles') && !/items|private_stuff/.test(wide), `tables open to everyone are named (${wide?.slice(0, 150)})`);
    const envs = ((await dash('GET', '/api/projects')).json?.projects ?? []).flatMap((p) => p.environments);
    ok(envs.find((e) => e.ref === REF)?.status === 'ready', 'the project is ready');

    ok(envs.find((e) => e.ref === REF)?.has_import_report === true, 'the project says it has a report');
    const kept = (await db.query('SELECT import_report AS r FROM hse_platform.environments WHERE ref = $1', [REF])).rows[0]?.r;
    ok(kept?.state === 'done' && kept.warnings.length === job.warnings.length && kept.result?.tables === 7 && !Number.isNaN(Date.parse(kept.at)), 'the report is kept with the project');
    ok(!JSON.stringify(kept).includes(TOKEN) && !JSON.stringify(kept).includes(KEY) && !JSON.stringify(kept).includes('s3cret'), 'with no secret in it');
    const again = await dash('GET', `/api/projects/supabase/import/${REF}`);
    ok(again.json?.at === kept?.at, 'and can be opened again');

    section('Supabase import · used like an app would');
    const anon = (await dash('GET', '/api/settings', undefined, as(REF))).json?.anonKey;
    const call = (path, init = {}, token = anon) =>
      fetch(`${env.url}/p/${REF}${path}`, { ...init, headers: { apikey: anon, authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });
    const login = await call('/auth/v1/token?grant_type=password', { method: 'POST', body: JSON.stringify({ email: 'hse-test-supa-alice@hse-test.invalid', password: PASSWORD }) }).then((x) => x.json());
    ok(login.user?.id === ALICE && login.user?.user_metadata?.name === 'أليس', 'the same password signs in, same user id');
    let res = await call('/rest/v1/items?select=title&order=id', {}, login.access_token);
    let body = await res.json();
    ok(res.ok && body.length === 2 && body[0].title === 'line one\nline \\. two\t اثنان', `a user sees only their rows, text unchanged (${JSON.stringify(body).slice(0, 100)})`);
    res = await call('/rest/v1/items?select=id');
    body = await res.json();
    ok(!res.ok || body.length === 0, 'without signing in: nothing');
    ok((await call('/rest/v1/notes?select=body').then((x) => x.json())).length === 0, 'a table without access rules in Supabase is closed here');
    ok(job.warnings.some((w) => w.startsWith('Access rules were OFF') && w.includes('public.notes')), 'and the report says which');
    ok(!(await call('/rest/v1/private_stuff', {}, login.access_token)).ok, 'a table closed to users stays closed');
    res = await call('/rest/v1/item_titles', {}, login.access_token);
    ok(res.ok && (await res.json()).length === 2, 'a view follows the access rules');

    let got = await call(`/storage/v1/object/authenticated/docs/${ALICE}/photo%20one.bin`, {}, login.access_token);
    ok(got.ok && Buffer.from(await got.arrayBuffer()).equals(bytes), 'their file, byte for byte, through the copied file rule');
    ok((await rows(`SELECT count(*)::int AS n FROM storage.objects WHERE owner = '${ALICE}'`))[0]?.n === 1, 'the file keeps its owner');

    const signup = await dash('POST', '/api/sql', { query: `INSERT INTO auth.users (email) VALUES ('hse-test-supa-new@hse-test.invalid')` }, as(REF));
    ok(signup.status === 200 && (await rows(`SELECT 1 FROM public.profiles WHERE email = 'hse-test-supa-new@hse-test.invalid'`)).length === 1, 'the sign-up trigger runs for new users');
    ok((await rows(`SELECT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE proname = 'handle_new_user'`))[0]?.o === 'hse_definer', 'a run-as-owner function gets the limited owner');
    ok((await rows(`SELECT pg_get_userbyid(proowner) AS o FROM pg_proc WHERE proname = 'count_users'`))[0]?.o === 'postgres' && job.warnings.some((m) => /count_users.*FULL database rights/.test(m)), 'one that reads the users table keeps full rights, and the report says so');
    ok((await rows(`SELECT 1 FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = 'items'`)).length === 1, 'realtime stays on');
    ok((await rows(`SELECT count(*)::int AS n FROM billing.plans`))[0]?.n === 2, 'other schemas come too');
    ok((await rows(`INSERT INTO public.items (title) VALUES ('next') RETURNING id`))[0]?.id === 4, 'numbering carries on');
    ok((await rows(`SELECT count(*)::int AS n FROM auth.identities WHERE provider = 'google'`))[0]?.n === 1, 'the Google sign-in link');
    ok((await rows(`SELECT secret_enc LIKE 'v1:%' AS sealed FROM auth.mfa_factors`))[0]?.sealed === true, 'the authenticator app, encrypted');
    ok((await rows(`SELECT count(*)::int AS n FROM hse_platform.schema_changes`))[0]?.n <= 2, 'the import is not listed as changes to promote');

    section('Supabase import · outside the database');
    const w = (x) => job.warnings.some((m) => x.test(m));
    ok(w(/needs-lib.*draft/s) && w(/stripe/), 'a function that needs a library: saved as a draft, the report says which import');
    ok(w(/"packed" was not copied/), 'a packed function: skipped, said so');
    ok(w(/type these secrets again.*HIDDEN/i), 'a secret Supabase hides: listed');
    ok(!JSON.stringify(job).includes('s3cret') && !JSON.stringify(job).includes(TOKEN), 'no secret or token in the report');
    // the functions service looks for new ones once a second
    await waitFor(async () => (res = await call('/functions/v1/hook-fn', { method: 'POST', body: '{}' })).ok);
    const said = await res.json().catch(() => ({}));
    ok(res.ok && said.secret === 's3cret' && said.text === 'é✓', 'a copied function runs, with its secret and its accents');
    ok(said.newer, 'keys under the newer Supabase names too');
    const fns = await rows(`SELECT name, access, active_version FROM hse_dashboard.functions ORDER BY name`);
    ok(fns.length === 3 && fns[0].name === 'hook-fn' && fns[0].access === 'public' && fns[1].name === 'needs-lib' && fns[1].active_version === null && fns[1].access === 'api_key' && fns[2].name === 'sendemail' && fns[2].active_version === 1, 'access follows verify_jwt; the other is a draft');
    const pics = await rows(`SELECT id, url, info->>'img' AS img, list[1] AS first, touched FROM public.pics ORDER BY id`);
    const now = new RegExp(`^https?://[^/]+/p/${REF}/storage/v1/object/public/docs/`);
    ok(now.test(pics[0]?.url) && pics[0].url.endsWith('/a b.png') && now.test(pics[0].img) && now.test(pics[0].first), `links to public files point here: text, JSON and lists (${pics[0]?.url})`);
    ok(pics[1]?.url.startsWith('https://elsewhere') && pics[2]?.url.startsWith(old), 'other links are left alone');
    ok(pics.every((p) => p.touched === 0), "the app's own triggers did not run for it");
    ok(w(/File links switched/) && w(/still mention your Supabase address.*pics\.url/) && w(/written in the code of: .*old_link/), 'the report says what was switched and what was not');
    const hooks = await rows(`SELECT name, table_name, events, target, function_name, url, headers, enabled, timeout_s FROM hse_scheduler.webhooks ORDER BY name`);
    ok(hooks.length === 3 && hooks[0].target === 'url' && hooks[0].url === 'https://hooks.example.com/x' && hooks[0].events.join() === 'DELETE' && hooks[0].enabled, 'a webhook to an address');
    ok(hooks[1].name === 'wh_ext_2' && !hooks[1].enabled && w(/"wh_ext" is named "wh_ext_2"/), 'one with the same name gets a number; switched off at Supabase stays off');
    ok(w(/"wh_before" on notes was not copied/), 'one that runs before the change: said so');
    ok(hooks[2].target === 'function' && hooks[2].function_name === 'hook-fn' && hooks[2].enabled && hooks[2].events.sort().join() === 'INSERT,UPDATE' && hooks[2].timeout_s === 2 && hooks[2].headers['x-extra'] === '1' && !('Authorization' in hooks[2].headers), 'a webhook to a function: events, time limit, own headers kept, Supabase key dropped');
    await rows(`INSERT INTO public.items (title) VALUES ('hook me')`);
    ok((await rows(`SELECT count(*)::int AS n FROM hse_scheduler.webhook_events`))[0]?.n >= 1, 'the webhook fires on a new row');
    const jobsRows = await rows(`SELECT name, schedule, action, enabled, url FROM hse_scheduler.jobs ORDER BY name`);
    const jobOf = (n) => jobsRows.find((j) => j.name === n);
    ok(jobsRows.length === 4 && jobOf('nightly-clean')?.action === 'sql' && jobOf('nightly-clean').enabled, 'a SQL job');
    ok(!!jobOf('imported') && !!jobOf('imported_2') && w(/"تقرير" is named "imported_2"/), 'jobs named in Arabic: both kept, and the report says how they are named');
    ok(jobOf('ping')?.action === 'url' && jobOf('ping').url === 'https://hooks.example.com/ping' && !jobOf('ping').enabled, 'a job that calls an address: copied OFF, to check');
    ok(w(/"secs" was not copied/), 'a job with a schedule not supported: said so');
    const st = (await dash('GET', '/api/auth-settings', undefined, as(REF))).json;
    const gen = st?.general ?? st?.settings?.general;
    const gg = st?.google ?? st?.settings?.google;
    ok(gen?.site_url === 'https://app.example.com' && gen.min_password_length === 10 && gen.otp_expiry_minutes === 30 && gen.require_email_confirm === true && gen.redirect_urls.length === 2, 'sign-in settings: address, redirects, password length, code time');
    ok(w(/Redirect URLs not copied.*-team\.example\.com/), 'a redirect address that can\'t be used: left out and named, the rest still copied');
    ok(gg?.client_ids?.length === 2 && gg.enabled, 'Google: both client ids');
    ok(w(/Google sign-in: type the client secret/) && w(/email server: .*type it/i), 'secrets Supabase hides: the report says what to type again');
    const tpl = (st?.templates ?? st?.settings?.templates)?.recovery;
    ok(tpl?.subject === 'Reset it' && /Reset:/.test(tpl?.html ?? ''), 'a changed email text');

    ok(w(/^Secrets not copied.*stripe_key/) && !w(/SUPABASE_URL/), 'a secret whose name can\'t be used: named');
    const caps = await waitFor(async () => {
      const f = await fetch(`${env.url}/p/${REF}/functions/v1/SendEmail`);
      return f.ok ? f.text() : null;
    }, 20_000);
    ok(caps === 'sent', 'a function with capitals in its name is still called the same way');

    section('Supabase import · not finished');
    const state = (st) => db.query(`UPDATE hse_platform.environments SET status = $2::text, import_report = import_report || jsonb_build_object('state', $3::text) WHERE ref = $1`, [REF, st, st === 'failed' ? 'failed' : 'done']);
    await state('failed');
    try {
      const half = ((await dash('GET', '/api/projects')).json?.projects ?? []).flatMap((p) => p.environments).find((e) => e.ref === REF);
      ok(half?.half_imported === true, 'the list says it is not complete');
      const again = await dash('POST', `/api/environments/${REF}/retry`);
      ok(again.status === 400 && /data is missing/.test(again.json?.error), 'Retry does not turn a failed import into a "ready" project');
    } finally {
      await state('ready');
    }

    section('Supabase import · source untouched');
    ok((await src.query('SELECT count(*)::int AS n FROM public.items')).rows[0].n === 3, 'still the same');
  } finally {
    server.close();
    await src.end();
    await drop();
  }
}
