// Archive / restore / delete projects and environments (docs/TECHNICAL.md, "Archive and delete").
// Makes a throwaway project (+ dev) and deletes it at the end, so nothing is left behind.
import { dash, db, env, ok, PREFIX, section, waitFor } from './lib.mjs';

const REF = `${PREFIX}-ar`;
const DEV = `${REF}-dev`;
const as = (ref) => ({ headers: { 'x-hse-project': ref } });
const projectList = async () => (await dash('GET', '/api/projects')).json?.projects ?? [];
const envOf = async (ref) => (await projectList()).flatMap((p) => p.environments).find((e) => e.ref === ref);
const dbExists = async (name) => !!(await db.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount;

export default async function () {
  section('Archive · setup');
  // a leftover from a run that stopped half-way
  if ((await projectList()).some((p) => p.ref === REF)) {
    await dash('POST', `/api/projects/${REF}/archive`);
    await dash('DELETE', `/api/projects/${REF}`, { confirm: REF });
  }
  let r = await dash('POST', '/api/projects', { name: 'HSE test archive', ref: REF, environments: ['dev'] });
  ok(r.status === 200, `throwaway project made (${r.json?.error ?? 'ok'})`);
  if (r.status !== 200) return;
  const prod = await envOf(REF);
  const dev = await envOf(DEV);
  const key = (await dash('POST', '/api/settings/reveal-service-key', {}, as(DEV))).json?.serviceKey;
  const api = `${env.url}/p/${DEV}`;
  const H = { apikey: key, authorization: `Bearer ${key}` };
  await fetch(`${api}/storage/v1/bucket`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'b', name: 'b' }) });
  r = await fetch(`${api}/storage/v1/object/b/a.txt`, { method: 'POST', headers: { ...H, 'content-type': 'text/plain' }, body: 'hello' });
  ok(r.ok, 'a file stored in dev');
  await dash('POST', '/api/functions', { name: 'hi', access: 'public' }, as(DEV));
  r = await dash('POST', '/api/functions/hi/deploy', { source: `Deno.serve(() => new Response('hi'))` }, as(DEV));
  ok(r.json?.version === 1, 'a function deployed in dev');

  section('Archive · what is refused');
  const first = (await projectList()).find((p) => p.environments.some((e) => e.is_default));
  ok((await dash('POST', `/api/projects/${first.ref}/archive`)).status === 400, 'the first project (this install) can\'t be archived');
  ok((await dash('POST', `/api/environments/${REF}/archive`)).status === 400, 'production alone can\'t be archived while it has dev');
  ok((await dash('DELETE', `/api/environments/${DEV}`, { confirm: DEV })).status === 400, 'delete needs archiving first');
  ok((await dash('POST', `/api/environments/${DEV}/archive`, {}, { cookie: null })).status === 401, 'needs signing in');

  section('Archive · an environment');
  r = await dash('POST', `/api/environments/${DEV}/archive`);
  ok(r.status === 200, `dev archived (${r.json?.error ?? 'ok'})`);
  ok((await envOf(DEV))?.status === 'archived', 'listed as archived');
  const off = await waitFor(async () => ((await fetch(`${api}/rest/v1/`, { headers: H })).status === 404 ? true : null), 25_000);
  ok(off, 'its API is off');
  // the functions service notices within a second
  ok(await waitFor(async () => (await fetch(`${api}/functions/v1/hi`)).status === 404, 5000), 'its functions are off');
  ok(await dbExists(dev.db_name), 'its database is kept');
  ok((await dash('GET', '/api/tables', undefined, as(DEV))).status === 404, 'the dashboard can\'t open it');
  ok((await dash('POST', `/api/environments/${DEV}/retry`)).status === 400, 'retry doesn\'t bring it back');

  r = await dash('POST', `/api/environments/${DEV}/restore`);
  ok(r.status === 200, `restored (${r.json?.error ?? 'ok'})`);
  const back = await waitFor(async () => {
    const x = await fetch(`${api}/storage/v1/object/b/a.txt`, { headers: H });
    return x.ok ? x.text() : null;
  }, 25_000);
  ok(back === 'hello', 'its file is still there');
  const fnBack = await waitFor(async () => ((await fetch(`${api}/functions/v1/hi`).then((x) => x.text())) === 'hi' ? true : null), 20_000);
  ok(fnBack, 'its function runs again');

  section('Delete · a project');
  await dash('POST', `/api/environments/${DEV}/archive`, { deleteAfterDays: 7 });
  await dash('POST', `/api/projects/${REF}/archive`);
  ok(!!(await envOf(DEV))?.delete_at, 'archiving the project without a date keeps dev\'s date');
  r = await dash('POST', `/api/projects/${REF}/archive`, { deleteAfterDays: 90 });
  const dates = (await projectList()).find((p) => p.ref === REF)?.environments.map((e) => e.delete_at);
  ok(dates?.length === 2 && dates.every(Boolean), 'a delete date reaches every environment (also one archived before)');
  ok(r.status === 200 && r.json?.archived?.length === 2, 'the whole project archived');
  ok((await dash('DELETE', `/api/projects/${REF}`, { confirm: 'wrong' })).status === 400, 'needs its name typed');
  r = await dash('DELETE', `/api/projects/${REF}`, { confirm: REF });
  ok(r.status === 200 && r.json?.deleted?.length === 2, `deleted (${r.json?.error ?? 'ok'})`);
  ok(r.json?.deleted?.every((d) => /before-delete\.dump$/.test(d.backup ?? '')), 'a last backup of each database first');
  ok(!(await projectList()).some((p) => p.ref === REF), 'the project is gone from the list');
  ok(!(await dbExists(prod.db_name)) && !(await dbExists(dev.db_name)), 'both databases are dropped');
  const gone = (await db.query('SELECT ref, backup_file FROM hse_platform.deleted_environments WHERE id = ANY($1)', [[prod.id, dev.id]])).rows;
  ok(gone.length === 2, 'recorded as deleted');
  const swept = await waitFor(async () => {
    const x = await db.query('SELECT count(*)::int AS n FROM hse_platform.deleted_environments WHERE id = $1 AND files_removed_at IS NOT NULL', [dev.id]);
    return x.rows[0].n === 1 ? true : null;
  }, 75_000);
  ok(swept, 'its files are removed by storage');

  section('Delete · the name can be used again');
  r = await dash('POST', '/api/projects', { name: 'HSE test archive', ref: REF });
  ok(r.status === 200, `same name again (${r.json?.error ?? 'ok'})`);
  const fresh = await envOf(REF);
  const k2 = (await dash('POST', '/api/settings/reveal-service-key', {}, as(REF))).json?.serviceKey;
  const buckets = await fetch(`${env.url}/p/${REF}/storage/v1/bucket`, { headers: { apikey: k2, authorization: `Bearer ${k2}` } }).then((x) => x.json());
  ok(fresh?.id !== prod.id && Array.isArray(buckets) && buckets.length === 0, 'it starts empty');

  // a function that runs as the owner with limited rights keeps that owner in a new dev copy
  r = await dash('POST', '/api/db-functions', { name: 'hse_test_ar_fn', returns: 'int', language: 'sql', security: 'definer', searchPath: '', access: 'none', body: 'SELECT 1' }, as(REF));
  ok(r.status === 200, `a limited owner function in production (${r.json?.error ?? 'ok'})`);
  r = await dash('POST', `/api/projects/${REF}/environments`, { kind: 'dev' });
  ok(r.status === 200, `dev added (${r.json?.error ?? 'ok'})`);
  const devFn = await waitFor(async () => (await dash('GET', '/api/db-functions', undefined, as(DEV))).json?.functions?.find((x) => x.name === 'hse_test_ar_fn') ?? null, 30_000);
  ok(devFn?.security_definer && devFn.full_rights === false, `the dev copy keeps limited rights (not the superuser) (${JSON.stringify(devFn && { d: devFn.security_definer, f: devFn.full_rights })})`);

  section('Delete · by itself (schedule)');
  ok((await dash('PUT', `/api/projects/${REF}/schedule`, { deleteAfterDays: 7 })).status === 400, 'only archived ones can be scheduled');
  r = await dash('POST', `/api/projects/${REF}/archive`, { deleteAfterDays: 30 });
  let at = (await envOf(REF))?.delete_at;
  const days = at ? Math.round((new Date(at) - Date.now()) / 86_400_000) : null;
  ok(r.status === 200 && days === 30, `archived, deleted by itself in 30 days (${days})`);
  ok((await dash('PUT', `/api/projects/${REF}/schedule`, { deleteAfterDays: 400 })).status === 400, 'at most 365 days');
  r = await dash('PUT', `/api/projects/${REF}/schedule`, { deleteAfterDays: null });
  ok(r.status === 200 && !(await envOf(REF))?.delete_at, 'set to never');
  r = await dash('PUT', `/api/projects/${REF}/schedule`, { deleteAfterDays: 7 });
  ok(r.status === 200 && !!(await envOf(REF))?.delete_at, 'set again (7 days)');
  await db.query(
    `UPDATE hse_platform.environments SET delete_at = now() - interval '1 minute' WHERE project_id = (SELECT project_id FROM hse_platform.environments WHERE id = $1)`,
    [fresh.id],
  );
  const auto = await waitFor(async () => ((await projectList()).some((p) => p.ref === REF) ? null : true), 80_000);
  ok(auto, 'deleted by itself when the day comes');
  const rec = (await db.query('SELECT backup_file, deleted_by FROM hse_platform.deleted_environments WHERE id = $1', [fresh.id])).rows[0];
  ok(rec?.deleted_by === 'schedule' && /before-delete\.dump$/.test(rec?.backup_file ?? ''), 'with a last backup, recorded as by the schedule');
  ok(!(await dbExists(fresh.db_name)), 'its database is dropped');

  section('Delete · a project in use, in one step');
  r = await dash('POST', '/api/projects', { name: 'HSE test archive', ref: REF, environments: ['dev'] });
  ok(r.status === 200, `made again with dev (${r.json?.error ?? 'ok'})`);
  const live = [await envOf(REF), await envOf(DEV)];
  ok((await dash('DELETE', `/api/projects/${REF}`, { confirm: REF })).status === 400, 'refused without saying it is in use');
  ok((await dash('DELETE', `/api/projects/${REF}`, { confirm: 'wrong', active: true })).status === 400, 'needs its name typed');
  ok((await dash('DELETE', `/api/projects/${first.ref}`, { confirm: first.ref, active: true })).status === 400, 'the first project (this install) can\'t be deleted');
  r = await dash('DELETE', `/api/projects/${REF}`, { confirm: REF, active: true });
  ok(r.status === 200 && r.json?.deleted?.length === 2 && r.json.deleted.every((d) => d.backup), `deleted, with last backups (${r.json?.error ?? 'ok'})`);
  ok(!(await projectList()).some((p) => p.ref === REF) && !(await dbExists(live[0].db_name)) && !(await dbExists(live[1].db_name)), 'the project and its databases are gone');
  ok(await waitFor(async () => ((await fetch(`${env.url}/p/${REF}/rest/v1/`, { headers: H })).status === 404 ? true : null), 25_000), 'its API is off');
  await waitFor(async () => {
    const x = await db.query('SELECT count(*)::int AS n FROM hse_platform.deleted_environments WHERE id = ANY($1) AND files_removed_at IS NOT NULL', [live.map((e) => e.id)]);
    return x.rows[0].n === 2 ? true : null;
  }, 75_000);
  await db.query('DELETE FROM hse_platform.deleted_environments WHERE project_ref = $1 AND files_removed_at IS NOT NULL', [REF]);
}
