// Moving changes dev → production (docs/TECHNICAL.md, "Moving changes"): changes made in the dashboard
// are recorded in dev, promoted in one transaction after a backup, data never copied.
// Uses the test project of multiproject.test.mjs (hse-test-mp + hse-test-mp-dev, kept between runs).
import { dash, env, ok, PREFIX, section, sleep, waitFor } from './lib.mjs';

const REF = `${PREFIX}-mp`;
const DEV = `${REF}-dev`;
const T = 'hse_test_pr_items';
const as = (ref) => ({ headers: { 'x-hse-project': ref } });
const sql = (query, ref) => dash('POST', '/api/sql', { query }, as(ref));
const changes = async (ref = DEV) => (await dash('GET', '/api/changes', undefined, as(ref))).json;
const ours = (d) => (d?.changes ?? []).filter((c) => c.statements.join(' ').includes('hse_test_pr'));
const rowsOf = (r) => r.json?.results?.at(-1)?.rows ?? [];

async function clean() {
  for (const ref of [DEV, REF]) {
    await dash('DELETE', `/api/functions/${PREFIX}-pr-fn`, undefined, as(ref)).catch(() => {});
    const hooks = (await dash('GET', '/api/webhooks', undefined, as(ref))).json?.webhooks ?? [];
    for (const h of hooks.filter((x) => x.name.startsWith(PREFIX))) await dash('DELETE', `/api/webhooks/${h.id}`, undefined, as(ref));
    await sql(
      `DROP TABLE IF EXISTS public.${T}, public.hse_test_pr_ok2, public.hse_test_pr_clash, public.hse_test_pr_tx CASCADE;
       DELETE FROM hse_platform.schema_changes WHERE array_to_string(statements, ' ') LIKE '%hse_test_pr%';`,
      ref,
    );
  }
}

export default async function () {
  section('Changes · recorded in dev');
  const list = (await dash('GET', '/api/projects')).json?.projects ?? [];
  if (!list.find((p) => p.ref === REF)?.environments.some((e) => e.ref === DEV && e.status === 'ready')) {
    ok(false, 'the test project (made by the multiproject suite) is missing');
    return;
  }
  await clean();
  let r = await sql(
    `CREATE TABLE public.${T} (id serial PRIMARY KEY, title text NOT NULL);
     GRANT SELECT ON public.${T} TO anon;
     CREATE POLICY "read all" ON public.${T} FOR SELECT TO anon USING (true);
     INSERT INTO public.${T} (title) VALUES ('a test row that stays in dev');`,
    DEV,
  );
  ok(r.status === 200, `table made in dev (${r.json?.error ?? 'ok'})`);
  await sql(`INSERT INTO public.${T} (title) VALUES ('only data');`, DEV);
  await dash('POST', `/api/tables/${T}/realtime`, { enabled: true }, as(DEV));
  let d = await changes();
  let mine = ours(d);
  ok(mine.length === 2, `one change per action: the table, the realtime switch (${mine.length})`);
  ok(mine[0]?.statements.length === 1 && mine[0].in[DEV]?.origin === 'local', 'the SQL editor run is one change');
  ok(!mine.some((c) => c.statements.some((s) => s.includes("'only data'") && !s.includes('CREATE'))), 'a data-only run is not recorded');
  ok(mine[1]?.statements.join(' ').includes('supabase_realtime'), 'the realtime switch is recorded');
  ok(d.envs.map((e) => e.kind).join(',') === 'dev,production' && d.envs[0].next === REF, `order: dev → production (${d.envs.map((e) => e.kind)})`);
  ok(!mine.some((c) => c.in[REF]), 'not in production yet');

  // a function + a webhook in dev: the webhook's trigger is a setting, not a change
  const fn = `${PREFIX}-pr-fn`;
  await dash('POST', '/api/functions', { name: fn, access: 'public' }, as(DEV));
  r = await dash('POST', `/api/functions/${fn}/deploy`, { source: `Deno.serve(() => Response.json({ v: 'dev-1' }));` }, as(DEV));
  ok(r.json?.version === 1, `function deployed in dev (${r.json?.error ?? 'ok'})`);
  r = await dash('POST', '/api/webhooks', { name: `${PREFIX}-pr-hook`, table_name: T, events: ['INSERT'], target: 'function', function_name: fn }, as(DEV));
  ok(r.status === 200, `webhook made in dev (${r.json?.error ?? 'ok'})`);
  ok(ours(await changes()).length === 2, 'the webhook is not recorded as a change');

  section('Changes · name and edit');
  const [c1, c2] = mine;
  ok((await dash('PATCH', `/api/changes/${c1.version}`, { name: 'Add the items table' }, as(DEV))).status === 200, 'named');
  r = await dash('PATCH', `/api/changes/${c1.version}`, { sql: c1.statements[0].replace(/INSERT INTO[^;]*;/, '') }, as(DEV));
  ok(r.status === 200, 'SQL edited (test row taken out)');
  d = await changes();
  const e1 = d.changes.find((c) => c.version === c1.version);
  ok(e1.name === 'Add the items table' && !e1.statements[0].includes('INSERT'), 'the edit is kept');
  ok((await dash('PATCH', `/api/changes/${c1.version}`, { name: 'x' }, as(REF))).status === 404, 'not editable from another environment');

  section('Changes · promote');
  ok((await dash('POST', '/api/changes/promote', { from: REF, to: DEV }, as(DEV))).status === 400, 'production → dev is refused');
  r = await dash('POST', '/api/changes/promote', { from: DEV, to: REF, versions: [c1.version] }, as(DEV));
  ok(r.status === 400 && /changed meanwhile/.test(r.json?.error), 'refused when the list differs from what was shown');
  const before = (await changes()).backups?.[REF]?.length ?? 0;
  r = await dash('POST', '/api/changes/promote', { from: DEV, to: REF, versions: [c1.version, c2.version] }, as(DEV));
  ok(r.status === 200 && r.json?.applied === 2, `promoted 2 changes (${r.json?.error ?? r.json?.applied})`);
  ok(/before-promote-from-dev\.dump$/.test(r.json?.backup ?? ''), `backup taken first (${r.json?.backup})`);
  const rows = rowsOf(await sql(`SELECT count(*)::int AS n FROM public.${T}`, REF));
  ok(rows[0]?.n === 0, 'the table is in production, without dev\'s rows');
  const pub = rowsOf(await sql(`SELECT count(*)::int AS n FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND tablename = '${T}'`, REF));
  ok(pub[0]?.n === 1, 'realtime is on there too');
  const pol = rowsOf(await sql(`SELECT count(*)::int AS n FROM pg_policies WHERE tablename = '${T}'`, REF));
  ok(pol[0]?.n === 1, 'with its access rule');
  const trig = rowsOf(await sql(`SELECT count(*)::int AS n FROM pg_trigger WHERE tgname LIKE 'hse_wh_%' AND tgrelid = 'public.${T}'::regclass`, REF));
  ok(trig[0]?.n === 0, 'dev\'s webhook is not copied');
  d = await changes();
  mine = ours(d);
  ok(mine.every((c) => c.in[REF]?.origin === 'promoted' && c.in[REF].from_env === DEV && c.in[REF].by_admin), 'production shows them as promoted, by whom');
  ok(mine.length === 2, 'promoting is not recorded as new changes');
  ok((d.backups?.[REF]?.length ?? 0) >= Math.min(before + 1, 10), 'the backup is listed');
  const file = d.backups[REF][0].file;
  const dl = await dash('GET', `/api/changes/backups/${REF}/${file}`, undefined, as(DEV));
  ok(dl.status === 200 && dl.text.startsWith('PGDMP'), 'and can be downloaded (a database dump)');
  ok((await dash('GET', `/api/changes/backups/${REF}/..%2F..%2Fetc%2Fpasswd`, undefined, as(DEV))).status === 404, 'no other files');
  ok((await dash('POST', '/api/changes/promote', { from: DEV, to: REF }, as(DEV))).status === 400, 'nothing left to promote');

  section('Changes · all or nothing');
  await sql(`CREATE TABLE public.hse_test_pr_clash (id int PRIMARY KEY);`, REF); // made directly in production
  await sql(`CREATE TABLE public.hse_test_pr_ok2 (id int PRIMARY KEY);`, DEV);
  await sql(`CREATE TABLE public.hse_test_pr_clash (id int PRIMARY KEY);`, DEV);
  d = await changes();
  const direct = ours(d).find((c) => c.in[REF]?.origin === 'local');
  ok(direct && !direct.in[DEV], 'a change made directly in production is shown as such');
  r = await dash('POST', '/api/changes/promote', { from: DEV, to: REF }, as(DEV));
  ok(r.status === 400 && /Nothing was changed/.test(r.json?.error), `a failing change stops the promotion (${r.json?.error?.slice(0, 80)})`);
  const ok2 = rowsOf(await sql(`SELECT to_regclass('public.hse_test_pr_ok2') IS NULL AS gone`, REF));
  ok(ok2[0]?.gone === true, 'and the change before it was undone too');
  const clash = ours(d).find((c) => c.in[DEV] && c.statements[0].includes('hse_test_pr_clash'));
  ok((await dash('PATCH', `/api/changes/${clash.version}`, { ignored: true }, as(DEV))).status === 200, 'the failing one set aside in dev');
  ok((await dash('PATCH', `/api/changes/${direct.version}`, { ignored: true }, as(REF))).status === 200, 'the direct one marked as seen in production');
  r = await dash('POST', '/api/changes/promote', { from: DEV, to: REF }, as(DEV));
  ok(r.status === 200 && r.json?.applied === 1, `then the rest goes through (${r.json?.error ?? r.json?.applied})`);

  await sql(`BEGIN; CREATE TABLE public.hse_test_pr_tx (id int); COMMIT;`, DEV);
  r = await dash('POST', '/api/changes/promote', { from: DEV, to: REF }, as(DEV));
  ok(r.status === 400 && /BEGIN/.test(r.json?.error), 'a change with its own BEGIN / COMMIT must be edited first');
  await sql(
    `CREATE OR REPLACE FUNCTION public.hse_test_pr_f() RETURNS int LANGUAGE plpgsql AS $$
BEGIN
  RETURN 1;
END
$$;`,
    DEV,
  );
  d = await changes();
  const txc = ours(d).find((c) => c.statements[0].includes('hse_test_pr_tx'));
  await dash('PATCH', `/api/changes/${txc.version}`, { sql: 'CREATE TABLE public.hse_test_pr_tx (id int);' }, as(DEV));
  r = await dash('POST', '/api/changes/promote', { from: DEV, to: REF }, as(DEV));
  ok(r.status === 200 && r.json?.applied === 2, `a function body's BEGIN … END is fine (${r.json?.error ?? r.json?.applied})`);
  await sql('DROP FUNCTION IF EXISTS public.hse_test_pr_f()', DEV);
  await sql('DROP FUNCTION IF EXISTS public.hse_test_pr_f()', REF);

  section('Changes · function code');
  r = await dash('POST', `/api/changes/functions/${fn}/promote`, { from: DEV, to: REF }, as(DEV));
  ok(r.status === 200 && r.json?.version >= 1, `function promoted to production (${r.json?.error ?? `v${r.json?.version}`})`);
  const pKey = (await dash('GET', '/api/settings', undefined, as(REF))).json?.anonKey;
  const out = await waitFor(async () => {
    const x = await fetch(`${env.url}/p/${REF}/functions/v1/${fn}`, { headers: { apikey: pKey } });
    return x.status === 200 ? x.json() : null;
  }, 10_000);
  ok(out?.v === 'dev-1', 'it runs in production with dev\'s code');
  d = await changes();
  const f = d.functions.find((x) => x.name === fn);
  ok(f?.in[REF]?.same_as.includes(DEV), 'the page shows production = dev');
  ok((await dash('POST', `/api/changes/functions/${fn}/promote`, { from: REF, to: DEV }, as(DEV))).status === 400, 'not backwards');
  ok((await dash('GET', '/api/changes', undefined, { cookie: null })).status === 401, 'all of this needs signing in');

  await sleep(200);
  await clean();
}
