// Export / import a project (docs/TECHNICAL.md, "Export and import"): one environment → one
// password-protected file → a new project with the same data, users, files, functions and secrets.
// Makes two throwaway projects and deletes them at the end.
import { dash, env, ok, PREFIX, section, totpCode, waitFor } from './lib.mjs';

const SRC = `${PREFIX}-tx`;
const DST = `${PREFIX}-tx2`;
const PASS = 'export-pass-1234';
const as = (ref) => ({ headers: { 'x-hse-project': ref } });
const keyOf = async (ref) => (await dash('POST', '/api/settings/reveal-service-key', {}, as(ref))).json?.serviceKey;
const anonOf = async (ref) => (await dash('GET', '/api/settings', undefined, as(ref))).json?.anonKey;
const call = (ref, path, key, init = {}) =>
  fetch(`${env.url}/p/${ref}${path}`, { ...init, headers: { apikey: key, authorization: `Bearer ${key}`, ...(init.headers ?? {}) } });
const importFile = (buf, password, ref = DST) =>
  dash('POST', `/api/projects/import?name=${encodeURIComponent('HSE test import')}&ref=${ref}`, undefined, {
    raw: buf,
    contentType: 'application/x-hse-export',
    headers: { 'x-hse-export-password': encodeURIComponent(password) },
  });
async function drop(ref) {
  const list = (await dash('GET', '/api/projects')).json?.projects ?? [];
  if (!list.some((p) => p.ref === ref)) return;
  await dash('POST', `/api/projects/${ref}/archive`);
  await dash('DELETE', `/api/projects/${ref}`, { confirm: ref });
}

export default async function () {
  section('Export · setup');
  await drop(SRC);
  await drop(DST);
  let r = await dash('POST', '/api/projects', { name: 'HSE test export', ref: SRC });
  ok(r.status === 200, `throwaway project made (${r.json?.error ?? 'ok'})`);
  if (r.status !== 200) return;
  const sk = await keyOf(SRC);
  const anon = await anonOf(SRC);
  await dash('POST', '/api/sql', { query: `CREATE TABLE public.items (id int PRIMARY KEY, label text); INSERT INTO public.items VALUES (1, 'one'), (2, 'اثنان');
    ALTER TABLE public.items ENABLE ROW LEVEL SECURITY; CREATE POLICY "read" ON public.items FOR SELECT TO anon USING (true); GRANT SELECT ON public.items TO anon;` }, as(SRC));
  // saved file links: this server's, one from an address it had before, one of another project, and a trigger that must stay quiet
  const pub = '/storage/v1/object/public/docs/a.png';
  const others = [`${env.url}/p/${SRC}-other${pub}`, `https://cdn.example.com${pub}`];
  await dash('POST', '/api/sql', { query: `CREATE TABLE public.pics (id int PRIMARY KEY, url text, more jsonb, list text[], small varchar(120) CHECK (small NOT LIKE '%/p/${DST}/%'), touched int NOT NULL DEFAULT 0);
    CREATE FUNCTION public.touch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.touched := OLD.touched + 1; RETURN NEW; END $$;
    CREATE TRIGGER touch BEFORE UPDATE ON public.pics FOR EACH ROW EXECUTE FUNCTION public.touch();
    INSERT INTO public.pics (id, url, more, list, small) VALUES
      (1, 'http://localhost:8005/p/${SRC}${pub}', '{"a": ["https://old.example.com/p/${SRC}${pub}", 5]}', ARRAY['x', 'https://old.example.com/p/${SRC}${pub}'], NULL),
      (2, 'see https://old.example.com/p/${SRC}${pub} and http://localhost:8005/p/${SRC}${pub}', NULL, NULL, 'http://a.test/p/${SRC}${pub}'),
      (3, '${others[0]}', '{"b": "${others[1]}"}', NULL, NULL);` }, as(SRC));
  const email = `tx-${Date.now()}@hse-test.invalid`;
  r = await call(SRC, '/auth/v1/admin/users', sk, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'Test-password-1', email_confirm: true }) });
  ok(r.ok, 'a user');
  // with 2-step on through an authenticator app (its secret is encrypted with this project's key)
  const tsi = await call(SRC, '/auth/v1/token?grant_type=password', anon, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'Test-password-1' }) }).then((x) => x.json());
  const authed = (token) => ({ method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` } });
  const fac = await call(SRC, '/auth/v1/factors', anon, { ...authed(tsi.access_token), body: JSON.stringify({ factor_type: 'totp' }) }).then((x) => x.json());
  const tch = await call(SRC, `/auth/v1/factors/${fac.id}/challenge`, anon, authed(tsi.access_token)).then((x) => x.json());
  r = await call(SRC, `/auth/v1/factors/${fac.id}/verify`, anon, { ...authed(tsi.access_token), body: JSON.stringify({ challenge_id: tch.id, code: totpCode(fac.totp?.secret ?? '') }) });
  ok(r.ok, 'the user has an authenticator app (2-step)');
  await call(SRC, '/storage/v1/bucket', sk, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'docs', name: 'docs' }) });
  const bytes = Buffer.from(Array.from({ length: 300_000 }, (_, i) => i % 251));
  r = await call(SRC, '/storage/v1/object/docs/a/b c.bin', sk, { method: 'POST', headers: { 'content-type': 'application/x-test' }, body: bytes });
  ok(r.ok, 'a file (300 kB, a space in its name)');
  await dash('POST', '/api/functions', { name: 'tok', access: 'api_key' }, as(SRC));
  await dash('POST', '/api/functions/tok/deploy', { source: `Deno.serve(() => Response.json({ t: Deno.env.get('API_TOKEN') ?? null }));` }, as(SRC));
  await dash('PUT', '/api/functions/tok/secrets', { key: 'API_TOKEN', value: 'tok_export' }, as(SRC));
  r = await dash('PUT', '/api/auth-settings/google', { enabled: false, client_id: 'x.apps.googleusercontent.com', client_secret: 'google-secret-1' }, as(SRC));
  const googleSet = (await dash('GET', '/api/auth-settings', undefined, as(SRC))).json?.settings?.google?.client_secret_set ?? (await dash('GET', '/api/auth-settings', undefined, as(SRC))).json?.google?.client_secret_set;
  ok(r.status === 200 && googleSet === true, `a sign-in provider secret (${r.json?.error ?? 'ok'})`);

  section('Export · make the file');
  const list = (await dash('GET', '/api/projects')).json?.projects ?? [];
  const first = list.flatMap((p) => p.environments).find((e) => e.is_default);
  ok((await dash('POST', `/api/environments/${SRC}/export`, { password: 'short' })).status === 400, 'a short password is refused');
  ok((await dash('POST', `/api/environments/${first.ref}/export`, { password: PASS })).status === 400, 'the first project (the install itself): refused, use backup.sh');
  ok((await dash('POST', `/api/environments/${SRC}/export`, { password: PASS }, { cookie: null })).status === 401, 'needs signing in');
  r = await dash('POST', `/api/environments/${SRC}/export`, { password: PASS });
  ok(r.status === 200 && r.json?.files === 1, `exported (${r.json?.error ?? `${r.json?.size} bytes`})`);
  const fileName = r.json?.file;
  ok((await dash('GET', '/api/exports/..%2F..%2Fetc%2Fpasswd')).status === 404, 'only export files can be downloaded');
  const dl = await dash('GET', `/api/exports/${fileName}`);
  ok(dl.status === 200 && dl.buf.length === r.json?.size, 'downloaded');
  const file = dl.buf;
  ok(file.subarray(0, 9).toString() === 'HSEXPORT1' && !file.includes(Buffer.from('tok_export')) && !file.includes(Buffer.from('google-secret-1')), 'the file is encrypted (no secret readable in it)');

  section('Import · checks');
  ok((await importFile(file, 'wrong-password-1')).json?.error === 'Wrong password', 'wrong password refused');
  const bad = Buffer.from(file);
  bad[Math.floor(bad.length / 2)] ^= 0xff;
  r = await importFile(bad, PASS);
  ok(r.status === 400 && /damaged|changed/.test(r.json?.error ?? ''), `a changed file is refused (${r.json?.error})`);
  ok((await importFile(Buffer.from('not an export at all, just text............................'), PASS)).status === 400, 'not an export file: refused');
  ok((await importFile(file, PASS, SRC)).status === 400, 'an address in use is refused');
  ok(!(await dash('GET', '/api/projects')).json?.projects.some((p) => p.ref === DST), 'nothing was made by the refused ones');

  section('Import · a new project');
  r = await importFile(file, PASS);
  ok(r.status === 200 && r.json?.files === 1, `imported (${r.json?.error ?? 'ok'})`);
  ok(r.json?.links === 4 && r.json?.linksFailed?.length === 1 && r.json.linksFailed[0].column === 'public.pics.small', `file links switched; the column that refuses is named (${JSON.stringify([r.json?.links, r.json?.linksFailed])})`);
  {
    const q = await dash('POST', '/api/sql', { query: 'SELECT * FROM public.pics ORDER BY id' }, as(DST));
    const [p1, p2, p3] = q.json?.results?.[0]?.rows ?? [];
    const now = p1?.url ?? '';
    ok(now.endsWith(`/p/${DST}${pub}`) && p1?.more?.a?.[0] === now && p1?.more?.a?.[1] === 5 && p1?.list?.[1] === now, `in text, JSON and lists (${now})`);
    ok(p2?.url === `see ${now} and ${now}`, 'more than one in a text');
    ok(p3?.url === others[0] && p3?.more?.b === others[1], "other projects' and other sites' links are left alone");
    ok([p1, p2, p3].every((p) => p?.touched === 0), "the app's triggers did not run");
    const src = await dash('POST', '/api/sql', { query: `SELECT count(*)::int AS n FROM public.pics WHERE url LIKE '%/p/${DST}/%'` }, as(SRC));
    ok(src.json?.results?.[0]?.rows?.[0]?.n === 0, 'the exported project is unchanged');
  }
  const sk2 = await keyOf(DST);
  const anon2 = await anonOf(DST);
  ok(sk2 && sk2 !== sk && anon2 !== anon, 'it has its own keys');
  // (its database API starts within a few seconds)
  const rows = await waitFor(async () => {
    const x = await call(DST, '/rest/v1/items?select=id,label&order=id', anon2);
    return x.status === 503 || x.status === 404 ? null : x.json(); // 404: not in its project list yet (a few seconds)
  }, 30_000);
  ok(Array.isArray(rows) && rows.length === 2 && rows[1].label === 'اثنان', `data and access rules came along (${JSON.stringify(rows)})`);
  ok((await call(DST, '/rest/v1/items', anon)).status === 401, "the old project's key doesn't open it");
  const kids = async (ref) => ((await call(ref, '/auth/v1/.well-known/jwks.json', anon2).then((x) => x.json())).keys ?? []).map((k) => k.kid);
  const [srcKids, dstKids] = [await kids(SRC), await kids(DST)];
  ok(srcKids.length > 0 && dstKids.length > 0 && !dstKids.some((k) => srcKids.includes(k)), "it doesn't trust the old project's signing keys (its users' tokens)");
  const signIn = await call(DST, '/auth/v1/token?grant_type=password', anon2, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password: 'Test-password-1' }) }).then((x) => x.json());
  ok(!!signIn.access_token, 'its users can sign in with their passwords');
  {
    const ch2 = await call(DST, `/auth/v1/factors/${fac.id}/challenge`, anon2, authed(signIn.access_token)).then((x) => x.json());
    const v2 = await call(DST, `/auth/v1/factors/${fac.id}/verify`, anon2, { ...authed(signIn.access_token), body: JSON.stringify({ challenge_id: ch2.id, code: totpCode(fac.totp?.secret ?? '', Date.now() + 30_000) }) });
    ok(v2.ok, `…and their authenticator app still works (${v2.status})`);
  }
  const got = await call(DST, '/storage/v1/object/docs/a/b c.bin', sk2);
  const gotBytes = Buffer.from(await got.arrayBuffer());
  ok(got.ok && gotBytes.equals(bytes) && got.headers.get('content-type') === 'application/x-test', 'the file came along (same bytes and type)');
  const out = await waitFor(async () => {
    const x = await call(DST, '/functions/v1/tok', anon2);
    return x.ok ? x.json() : null;
  }, 30_000);
  ok(out?.t === 'tok_export', `the function and its secret work (${JSON.stringify(out)})`);
  const s2 = (await dash('GET', '/api/auth-settings', undefined, as(DST))).json;
  ok((s2?.settings?.google ?? s2?.google)?.client_secret_set === true, 'the sign-in provider secret is readable');
  ok((await dash('GET', '/api/activity', undefined, as(DST))).json?.events?.some((e) => e.action === 'project_imported'), 'in the activity log');

  await drop(DST);
  await drop(SRC);
  ok(!(await dash('GET', '/api/projects')).json?.projects.some((p) => p.ref === SRC || p.ref === DST), 'throwaway projects removed');
}
