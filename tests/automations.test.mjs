// Scheduled jobs + outgoing database webhooks (run by the scheduler service).
import { dash, db, ok, PREFIX, section, sleep, uniq, waitFor } from './lib.mjs';

const RECEIVER = `import { createClient } from 'npm:@supabase/supabase-js@2';
import { createHmac, timingSafeEqual } from 'node:crypto';
Deno.serve(async (req) => {
  const body = await req.text();
  const [t, v1] = (req.headers.get('x-hse-signature') ?? '').split(',').map((p) => p.split('=')[1]);
  const want = createHmac('sha256', Deno.env.get('WEBHOOK_SECRET') ?? '').update(t + '.' + body).digest('hex');
  const sigOk = !!v1 && v1.length === want.length && timingSafeEqual(Buffer.from(v1), Buffer.from(want));
  const p = body ? JSON.parse(body) : {};
  const note = p.record?.note ?? p.old_record?.note ?? null;
  if (note === 'fail') return new Response('temporary problem', { status: 500 });
  if (note === 'reject') return new Response('bad request', { status: 400 });
  const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  await sb.from('hse_test_hook_log').insert({ kind: p.type ?? 'job', note, sig_ok: sigOk, event_id: req.headers.get('x-hse-event-id'), typed: req.headers.get('x-test-key') });
  return Response.json({ ok: true });
});`;

export default async function () {
  const fn = `${PREFIX}-receiver-${uniq()}`;
  await db.query(`
    CREATE TABLE public.hse_test_job_log (id serial primary key, who text, at timestamptz default now());
    CREATE TABLE public.hse_test_hook_log (id serial primary key, kind text, note text, sig_ok boolean, event_id text, typed text);
    CREATE TABLE public.hse_test_orders (id serial primary key, note text);`);
  await dash('POST', '/api/functions', { name: fn });
  const dep = await dash('POST', `/api/functions/${fn}/deploy`, { source: RECEIVER });
  ok(dep.json?.version === 1, 'receiver function deployed');
  const health = await dash('GET', '/api/jobs');
  ok(health.json?.schedulerOk === true, 'scheduler is running');

  section('Jobs · checks');
  const bad = async (body, what) => {
    const r = await dash('POST', '/api/jobs', { name: `${PREFIX}-bad-${uniq()}`, timezone: 'UTC', action: 'sql', sql: 'select 1', ...body });
    ok(r.status === 400, `${what} refused (${r.json?.error})`);
  };
  await bad({ schedule: '61 * * * *' }, 'invalid schedule');
  await bad({ schedule: '* * * * * *' }, 'seconds field (6 parts)');
  await bad({ schedule: '0 3 * * *', timezone: 'Mars/Base' }, 'unknown time zone');
  await bad({ schedule: '0 3 * * *', action: 'url', url: 'http://127.0.0.1/x' }, 'internal URL');
  await bad({ schedule: '0 3 * * *', action: 'url', url: 'http://dashboard:3000/api' }, 'internal service name');
  const pv = await dash('POST', '/api/jobs/preview', { schedule: '0 3 * * *', timezone: 'Asia/Riyadh' });
  ok(pv.json?.runs?.length === 5 && new Date(pv.json.runs[0]).getUTCHours() === 0, 'preview: 03:00 Riyadh = 00:00 UTC');

  section('Jobs · running');
  const mk = async (extra) => {
    const r = await dash('POST', '/api/jobs', { name: `${PREFIX}-job-${uniq()}`, schedule: '0 3 * * *', timezone: 'UTC', timeout_s: 30, ...extra });
    return r.json?.id;
  };
  const runs = async (id) => (await dash('GET', `/api/jobs/${id}`)).json?.runs ?? [];
  const lastRun = (id, n = 1) => waitFor(async () => {
    const r = await runs(id);
    return r.length >= n && r.slice(0, n).every((x) => x.status !== 'running') ? r : null;
  }, 10_000);

  const sqlJob = await mk({ action: 'sql', sql: 'INSERT INTO public.hse_test_job_log (who) SELECT current_user;' });
  await dash('POST', `/api/jobs/${sqlJob}/run`);
  let r = await lastRun(sqlJob);
  ok(r?.[0]?.status === 'ok' && r[0].trigger === 'manual', `"Run now" works (${r?.[0]?.message})`);
  const who = (await db.query('SELECT who FROM public.hse_test_job_log')).rows[0]?.who;
  ok(who === 'service_role', `SQL jobs run as service_role, not the owner (${who})`);

  const sneaky = await mk({ action: 'sql', sql: 'SELECT count(*) FROM hse_dashboard.admins;' });
  await dash('POST', `/api/jobs/${sneaky}/run`);
  r = await lastRun(sneaky);
  ok(r?.[0]?.status === 'error' && /permission denied/.test(r[0].message), "SQL jobs can't read the dashboard's private tables");

  const slow = await mk({ action: 'sql', sql: 'SELECT pg_sleep(4);', timeout_s: 1 });
  await dash('POST', `/api/jobs/${slow}/run`);
  r = await lastRun(slow);
  ok(r?.[0]?.status === 'error' && /timeout/.test(r[0].message), `time limit enforced (${r?.[0]?.message})`);

  const overlap = await mk({ action: 'sql', sql: 'SELECT pg_sleep(3);', timeout_s: 10 });
  await dash('POST', `/api/jobs/${overlap}/run`);
  await sleep(1500);
  await dash('POST', `/api/jobs/${overlap}/run`);
  r = await lastRun(overlap, 2);
  ok(r && r.some((x) => x.status === 'skipped') && r.some((x) => x.status === 'ok'), 'no overlapping runs (second one skipped)');

  const fnJob = await mk({ action: 'function', function_name: fn, method: 'POST', body: '{"type":"job"}' });
  await dash('POST', `/api/jobs/${fnJob}/run`);
  r = await lastRun(fnJob);
  const got = await waitFor(async () => (await db.query(`SELECT 1 FROM public.hse_test_hook_log WHERE kind = 'job'`)).rowCount > 0);
  ok(r?.[0]?.status === 'ok' && got, 'function job calls the function');

  // on schedule: make it due now
  await db.query(`UPDATE hse_scheduler.jobs SET next_run_at = now() + interval '1 second' WHERE id = $1`, [sqlJob]);
  r = await waitFor(async () => {
    const x = await runs(sqlJob);
    return x.find((y) => y.trigger === 'schedule' && y.status !== 'running') ? x : null;
  }, 8000);
  ok(!!r, 'runs on its schedule');
  const next = (await dash('GET', `/api/jobs/${sqlJob}`)).json?.job.next_run_at;
  ok(next && new Date(next) > new Date(), 'next run moved to the future');

  const off = await mk({ action: 'sql', sql: 'select 1', enabled: false });
  await sleep(2000);
  ok((await dash('GET', `/api/jobs/${off}`)).json?.job.next_run_at === null, 'disabled job has no next run');

  section('Webhooks · deliveries');
  const mkHook = async (extra) => dash('POST', '/api/webhooks', { name: `${PREFIX}-hook-${uniq()}`, table_name: 'hse_test_orders', target: 'function', function_name: fn, ...extra });
  ok((await mkHook({ events: ['INSERT'], target: 'url', url: 'http://10.0.0.5/hook' })).status === 400, 'internal URL refused');
  ok((await mkHook({ events: [] })).status === 400, 'no events refused');
  const hook = await mkHook({ events: ['INSERT', 'UPDATE', 'DELETE'] });
  ok(hook.status === 200 && /^[0-9a-f]{64}$/.test(hook.json?.secret), 'webhook created, signing secret shown once');
  const hid = hook.json.id;
  await dash('PUT', `/api/functions/${fn}/secrets`, { key: 'WEBHOOK_SECRET', value: hook.json.secret });
  await sleep(1500);

  await db.query(`INSERT INTO public.hse_test_orders (note) VALUES ('a')`);
  await db.query(`UPDATE public.hse_test_orders SET note = 'b'`);
  await db.query(`DELETE FROM public.hse_test_orders`);
  await db.query(`BEGIN; INSERT INTO public.hse_test_orders (note) VALUES ('rolled-back'); ROLLBACK;`);
  const log = await waitFor(async () => {
    const x = await db.query(`SELECT kind, note, sig_ok FROM public.hse_test_hook_log WHERE kind <> 'job' ORDER BY id`);
    return x.rows.length >= 3 ? x.rows : null;
  }, 10_000);
  ok(log?.map((x) => x.kind).join(',') === 'INSERT,UPDATE,DELETE', `added / changed / deleted rows delivered in order (${log?.map((x) => x.kind).join(',')})`);
  ok(log?.every((x) => x.sig_ok), 'every delivery has a valid signature');
  await sleep(1000);
  ok(!(await db.query(`SELECT 1 FROM public.hse_test_hook_log WHERE note = 'rolled-back'`)).rowCount, 'rolled-back changes are not sent');

  await dash('POST', `/api/webhooks/${hid}/test`);
  ok(await waitFor(async () => (await db.query(`SELECT 1 FROM public.hse_test_hook_log WHERE kind = 'TEST'`)).rowCount > 0), '"Send test event" works');

  section('Webhooks · failures and retries');
  await db.query(`INSERT INTO public.hse_test_orders (note) VALUES ('fail'), ('reject')`);
  const evs = await waitFor(async () => {
    const e = (await dash('GET', `/api/webhooks/${hid}`)).json?.events ?? [];
    const f = e.find((x) => x.payload.includes('"fail"'));
    const j = e.find((x) => x.payload.includes('"reject"'));
    return f?.attempts >= 1 && j?.attempts >= 1 ? { f, j } : null;
  }, 10_000);
  ok(evs?.f.status === 'pending' && evs.f.last_status_code === 500, 'server error (500) → will be retried');
  ok(evs?.j.status === 'failed' && evs.j.last_status_code === 400, 'rejected (400) → failed, no retries');
  const second = await waitFor(async () => {
    const e = (await dash('GET', `/api/webhooks/${hid}`)).json?.events ?? [];
    const f = e.find((x) => x.id === evs?.f.id);
    return f?.attempts >= 2 ? f : null;
  }, 25_000);
  ok(second?.attempts >= 2, `retried automatically after ~10 s (tries: ${second?.attempts})`);
  const retry = await dash('POST', `/api/webhooks/${hid}/events/${evs?.j.id}/retry`);
  ok(retry.status === 200, '"Retry" puts a failed delivery back in the queue');

  section('Webhooks · secret, disable, delete');
  const rev = await dash('POST', `/api/webhooks/${hid}/secret`, {});
  ok(rev.json?.secret === hook.json.secret, 'secret can be revealed again');
  const detail = await dash('GET', `/api/webhooks/${hid}`);
  ok(!detail.text.includes(hook.json.secret), 'secret is not in the normal view');
  const w = detail.json.webhook;
  await dash('PUT', `/api/webhooks/${hid}`, { ...w, enabled: false });
  const before = (await db.query('SELECT count(*)::int AS n FROM hse_scheduler.webhook_events WHERE webhook_id = $1', [hid])).rows[0].n;
  await db.query(`INSERT INTO public.hse_test_orders (note) VALUES ('while-off')`);
  const after = (await db.query('SELECT count(*)::int AS n FROM hse_scheduler.webhook_events WHERE webhook_id = $1', [hid])).rows[0].n;
  ok(after === before, 'disabled webhook sends nothing');
  ok((await dash('DELETE', `/api/webhooks/${hid}`)).status === 200, 'deleted');

  // headers typed for a function: sent and kept on save; a typed Authorization never replaces the service key
  const typed = await mkHook({ events: ['INSERT'], headers: { 'X-Test-Key': 'k1', Authorization: 'Bearer wrong', ApiKey: 'wrong' } });
  const tw = (await dash('GET', `/api/webhooks/${typed.json?.id}`)).json?.webhook;
  await dash('PUT', `/api/webhooks/${typed.json?.id}`, { ...tw, timeout_s: 9 });
  await db.query("INSERT INTO public.hse_test_orders (note) VALUES ('typed')");
  const typedRow = await waitFor(async () => (await db.query("SELECT typed FROM public.hse_test_hook_log WHERE note = 'typed'")).rows[0], 20_000);
  ok(typedRow?.typed === 'k1', 'typed headers reach the function, with the service key');
  await dash('DELETE', `/api/webhooks/${typed.json?.id}`);
  const trig = await db.query(`SELECT 1 FROM pg_trigger WHERE tgname = $1`, [`hse_wh_${hid.replace(/-/g, '')}`]);
  ok(trig.rowCount === 0, 'its database trigger is removed');
}
