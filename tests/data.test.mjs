// Database access rules through the REST API, views, and the dashboard Security check.
import { client, dash, db, makeUser, ok, section, sleep } from './lib.mjs';

export default async function () {
  section('Data · access rules through the API');
  const ua = await makeUser('a');
  const ub = await makeUser('b');
  const A = client();
  await A.auth.signInWithPassword({ email: ua.email, password: ua.password });
  await db.query(`
    CREATE TABLE public.hse_test_notes (id serial primary key, user_id uuid not null, body text);
    CREATE POLICY own ON public.hse_test_notes FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
    CREATE VIEW public.hse_test_notes_view AS SELECT * FROM public.hse_test_notes;
    CREATE MATERIALIZED VIEW public.hse_test_notes_mv AS SELECT * FROM public.hse_test_notes;`);
  await db.query(`INSERT INTO public.hse_test_notes (user_id, body) VALUES ($1,'A private'), ($2,'B private')`, [ua.id, ub.id]);
  await sleep(1500); // the REST API reloads its schema

  let r = await A.from('hse_test_notes').select('body');
  ok(r.data?.length === 1 && r.data[0].body === 'A private', `table: user sees only their own row (${JSON.stringify(r.data ?? r.error?.message)})`);
  r = await A.from('hse_test_notes_view').select('body');
  ok(r.data?.length === 1 && r.data[0].body === 'A private', 'view: same rules as the table');
  r = await A.from('hse_test_notes_mv').select('body');
  ok(!!r.error, 'materialized view: not reachable');
  r = await client().from('hse_test_notes').select('body');
  ok(!r.data?.length, 'signed out: sees nothing');

  section('Dashboard · Security check');
  r = await dash('GET', '/api/security-check');
  const mine = (r.json?.issues ?? []).filter((i) => i.object.includes('hse_test'));
  ok(r.status === 200 && mine.length === 0, 'safe test objects → no warnings');
  await db.query(`ALTER VIEW public.hse_test_notes_view SET (security_invoker = off);
    CREATE TABLE public.hse_test_open (id int); ALTER TABLE public.hse_test_open DISABLE ROW LEVEL SECURITY;
    CREATE POLICY "hse_test everyone edits" ON public.hse_test_notes FOR UPDATE TO authenticated USING (true);`);
  r = await dash('GET', '/api/security-check');
  const found = (r.json?.issues ?? []).map((i) => i.object).filter((o) => o.includes('hse_test'));
  ok(found.length === 3, `risky test objects flagged: ${found.join(' · ')}`);
}
