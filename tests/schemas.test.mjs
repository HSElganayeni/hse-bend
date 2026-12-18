// Database → Schemas (which schemas the API serves, per environment) and Browse (read only,
// secrets hidden). Makes a throwaway project (its structure changes must not mix with other suites').
import { dash, env, ok, PREFIX, section, uniq, waitFor } from './lib.mjs';

const DEV = `${PREFIX}-sc`;
const as = { headers: { 'x-hse-project': DEV } };
const sql = (query) => dash('POST', '/api/sql', { query }, as);
const schemas = async () => (await dash('GET', '/api/schemas', undefined, as)).json?.schemas ?? [];

export default async function () {
  section('Schemas · served by the API');
  await drop();
  const made = await dash('POST', '/api/projects', { name: 'HSE test schemas', ref: DEV });
  ok(made.status === 200, `throwaway project made (${made.json?.error ?? 'ok'})`);
  if (made.status !== 200) return;
  const S = `tapi_${uniq()}`.slice(0, 30);
  const anon = (await dash('GET', '/api/settings', undefined, as)).json?.anonKey;
  const rpc = (profile) =>
    fetch(`${env.url}/p/${DEV}/rest/v1/rpc/ping`, {
      method: 'POST',
      headers: { apikey: anon, authorization: `Bearer ${anon}`, 'content-type': 'application/json', 'content-profile': profile },
      body: '{}',
    });
  ok((await dash('GET', '/api/schemas', undefined, { ...as, cookie: null })).status === 401, 'needs signing in');
  let list = await schemas();
  ok(list.find((s) => s.name === 'public')?.exposed && list.find((s) => s.name === 'auth')?.app === false, 'public is served; auth is listed as the stack\'s');
  for (const n of ['auth', 'pg_x', 'hse_x', 'Bad Name'])
    ok((await dash('POST', '/api/schemas', { name: n }, as)).status === 400, `"${n}" refused as a name`);
  let r = await dash('POST', '/api/schemas', { name: S }, as);
  ok(r.status === 200 && (await schemas()).find((s) => s.name === S)?.exposed === false, `new schema made, off at first (${r.json?.error ?? 'ok'})`);
  r = await dash('POST', '/api/db-functions', { schema: S, name: 'ping', returns: 'text', language: 'sql', access: 'anon', body: `SELECT 'pong'` }, as);
  ok(r.status === 200, `a function in it (${r.json?.error ?? 'ok'})`);
  ok((await rpc(S)).status >= 400, 'not reachable while off');

  ok((await dash('PUT', '/api/schemas/exposed', { schemas: ['auth'] }, as)).status === 400, "the stack's schemas can't be served");
  r = await dash('PUT', '/api/schemas/exposed', { schemas: [S] }, as);
  ok(r.status === 200 && r.json?.exposed?.join() === `public,${S}`, 'turned on (public stays)');
  ok(!((await dash('GET', '/api/changes', undefined, as)).json?.changes ?? []).some((c) => c.statements.join(' ').includes('GRANT USAGE ON SCHEMA "public"')), 'a setting, not a change to promote');
  const pong = await waitFor(async () => {
    const x = await rpc(S);
    return x.ok ? x.json() : null;
  }, 20_000);
  ok(pong === 'pong', `apps reach it with .schema('${S}')`);
  ok((await rpc('public')).status === 404, 'public is unchanged');

  await sql(`CREATE TABLE ${S}.open_items (id int PRIMARY KEY)`);
  const issues = (await dash('GET', '/api/security-check', undefined, as)).json?.issues ?? [];
  ok(issues.some((i) => i.level === 'high' && i.object.includes(`${S}.open_items`)), 'the security check covers served schemas (a table without access rules)');

  r = await dash('PUT', '/api/schemas/exposed', { schemas: [] }, as);
  ok(r.status === 200 && (await schemas()).find((s) => s.name === S)?.exposed === false, 'turned off');
  ok(await waitFor(async () => ((await rpc(S)).status >= 400 ? true : null), 20_000), 'not reachable again');

  section('Browse · read only, secrets hidden');
  const tables = (await dash('GET', '/api/browse/auth', undefined, as)).json?.tables ?? [];
  ok(tables.some((t) => t.name === 'users'), 'auth tables are listed');
  r = await dash('GET', '/api/browse/auth/users', undefined, as);
  const pw = r.json?.columns?.find((c) => c.name === 'encrypted_password');
  ok(r.status === 200 && pw?.hidden === true, 'password column marked hidden');
  ok(!/\$argon2|\$2[aby]\$/.test(r.text), 'no password hash in the answer');
  ok((r.json?.rows ?? []).every((x) => x.encrypted_password === null || x.encrypted_password === '••••••'), 'hidden values are dots');
  ok((await dash('GET', '/api/browse/hse_dashboard', undefined, as)).status === 404, 'the dashboard\'s own tables (admins, secrets) are not browsable');
  ok((await dash('GET', '/api/browse/pg_catalog/pg_authid', undefined, as)).status === 404, 'system tables are not browsable');
  ok((await dash('GET', `/api/browse/auth/users"; DROP TABLE x; --`, undefined, as)).status === 404, 'odd table names: not found');
  ok((await dash('GET', `/api/browse/${S}/open_items`, undefined, as)).json?.columns?.length === 1, 'your own schemas too');

  await drop();
}
async function drop() {
  if (!(await dash('GET', '/api/projects')).json?.projects.some((p) => p.ref === DEV)) return;
  await dash('POST', `/api/projects/${DEV}/archive`);
  await dash('DELETE', `/api/projects/${DEV}`, { confirm: DEV });
}
