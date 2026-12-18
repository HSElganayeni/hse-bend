// Access rules page: list, plain-language summaries, custom rules (one statement only), edit,
// delete, risk flags, files and private-channel rules — and that a rule made here really works.
import { PREFIX, admin, dash, db, makeUser, ok, section, uniq, userClient, userToken } from './lib.mjs';

const T = 'hse_test_rules';

export default async function () {
  await db.query(`CREATE TABLE public.${T} (id serial PRIMARY KEY, user_id uuid NOT NULL, body text)`);
  await db.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.${T} TO authenticated`);
  const tableOf = async () => (await dash('GET', '/api/policies')).json?.tables?.find((t) => t.name === T);

  section('Access rules · tables');
  let t = await tableOf();
  ok(t?.rls === true && t.policies.length === 0, 'new table: rules on, no rules yet (server only)');

  const own = { kind: 'table', table: T, name: 'hse_test own rows', command: 'SELECT', roles: ['authenticated'], using: 'user_id = (SELECT auth.uid())' };
  let r = await dash('POST', '/api/policies', own);
  ok(r.status === 200, 'custom rule added');
  t = await tableOf();
  const rule = t?.policies?.find((p) => p.name === own.name);
  ok(/Signed-in users can read only their own rows \(user_id\)/.test(rule?.summary ?? ''), `explained in plain words ("${rule?.summary}")`);

  r = await dash('POST', '/api/policies', { ...own, name: 'hse_test sneaky', using: `true) ; DROP TABLE public.${T}; --` });
  const still = await db.query(`SELECT to_regclass('public.${T}') AS t`);
  ok(r.status === 400 && still.rows[0].t !== null, 'a second SQL command inside a condition is refused');
  ok((await dash('POST', '/api/policies', { ...own, name: 'hse_test x', command: 'INSERT' })).status === 400, '"add" rule with a USING condition refused');
  ok((await dash('POST', '/api/policies', { ...own, name: 'hse_test x', roles: ['postgres'] })).status === 400, 'unknown role refused');
  ok((await dash('POST', '/api/policies', { ...own, kind: 'auth', name: 'hse_test x' })).status === 400, "the stack's own tables can't get rules here");
  ok((await dash('POST', '/api/policies', { ...own, table: 'users; drop', name: 'hse_test x' })).status === 400, 'bad table name refused');
  ok((await dash('POST', '/api/policies', own)).status === 400, 'duplicate name refused');

  r = await dash('POST', '/api/policies/check', { kind: 'table', table: T, expr: 'user_id = (SELECT auth.uid())' });
  const r2 = await dash('POST', '/api/policies/check', { kind: 'table', table: T, expr: 'no_such_column = 1' });
  const r3 = await dash('POST', '/api/policies/check', { kind: 'table', table: T, expr: `true; DROP TABLE public.${T}` });
  const still2 = await db.query(`SELECT to_regclass('public.${T}') AS t`);
  ok(r.json?.ok === true && r2.json?.ok === false && r3.json?.ok === false && still2.rows[0].t !== null, '"Check condition": valid / invalid / injection all handled');

  // the rule really works through the API
  const ua = await makeUser('rula');
  const ub = await makeUser('rulb');
  await db.query(`INSERT INTO public.${T} (user_id, body) VALUES ($1, 'A row'), ($2, 'B row')`, [ua.id, ub.id]);
  const seen = await userClient(await userToken(ua)).from(T).select('body');
  ok(JSON.stringify(seen.data) === '[{"body":"A row"}]', 'the rule works: user A sees only A\'s row');

  r = await dash('POST', '/api/policies', { ...own, replace: own.name, name: 'hse_test own rows v2', command: 'ALL', check: 'user_id = (SELECT auth.uid())' });
  t = await tableOf();
  ok(r.status === 200 && t.policies.some((p) => p.name === 'hse_test own rows v2' && p.command === 'ALL') && !t.policies.some((p) => p.name === own.name), 'edit replaces the rule (renamed, now read + write)');

  r = await dash('POST', '/api/policies', { kind: 'table', table: T, name: 'hse_test anyone edits', command: 'ALL', roles: ['public'], using: 'true', check: 'true' });
  const pol = (await dash('GET', '/api/policies')).json;
  const risky = pol.tables.find((x) => x.name === T).policies.find((p) => p.name === 'hse_test anyone edits');
  ok(risky?.risks?.some((x) => /even signed out/.test(x)), 'risky rule flagged');
  ok(pol.issues?.some((i) => i.object.includes(T)), 'and listed under "things to check"');
  r = await dash('DELETE', '/api/policies', { kind: 'table', table: T, name: 'hse_test anyone edits' });
  ok(r.status === 200 && !(await tableOf()).policies.some((p) => p.name === 'hse_test anyone edits'), 'rule deleted');

  await dash('POST', `/api/tables/${T}/rls`, { enabled: false });
  t = await tableOf();
  ok(t.rls === false && t.reachable === true, 'rules turned off: shown as open to everyone');
  await dash('POST', `/api/tables/${T}/rls`, { enabled: true });

  section('Access rules · files and private channels');
  const bucket = `${PREFIX}-rules-${uniq()}`;
  await admin().storage.createBucket(bucket, { public: false });
  r = await dash('POST', '/api/storage/policies', { bucket, template: 'user_folder' });
  const st = (await dash('GET', '/api/policies')).json?.storage;
  const fileRule = st?.policies?.find((p) => p.bucket === bucket);
  ok(r.status === 200 && st.buckets.some((b) => b.id === bucket) && /files in bucket .* only in their own folder/.test(fileRule?.summary ?? ''), `file rule grouped by bucket ("${fileRule?.summary}")`);

  r = await dash('POST', '/api/policies', {
    kind: 'realtime',
    name: 'hse_test own room',
    command: 'SELECT',
    roles: ['authenticated'],
    using: "realtime.topic() = 'room:' || (SELECT auth.uid())::text",
  });
  const rt = (await dash('GET', '/api/policies')).json?.realtime?.policies?.find((p) => p.name === 'hse_test own room');
  ok(r.status === 200 && /can receive on channel "room:<their id>"/.test(rt?.summary ?? ''), `private-channel rule ("${rt?.summary}")`);
  r = await dash('DELETE', '/api/policies', { kind: 'realtime', name: 'hse_test own room' });
  ok(r.status === 200, 'private-channel rule deleted');
}
