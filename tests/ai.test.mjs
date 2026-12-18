// AI access (MCP at /mcp on the dashboard): keys, read-only vs change keys, the read-only role's
// limits (no secrets, no writes, no server files), SQL changes, function deploys, activity log.
import http from 'node:http';
import { PREFIX, dash, db, env, ok, section, uniq } from './lib.mjs';

let rpcId = 0;
function mcp(token, method, params = {}) {
  const u = new URL('/mcp', env.dashboard);
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        headers: {
          host: 'localhost',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': body.length,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString());
          } catch {
            /* not JSON */
          }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
const call = async (token, name, args = {}) => {
  const r = await mcp(token, 'tools/call', { name, arguments: args });
  const res = r.json?.result;
  const text = res?.content?.[0]?.text ?? '';
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { error: !!res?.isError, text, data };
};

export default async function () {
  section('AI access · keys');
  ok((await mcp(null, 'tools/list')).status === 401, 'no key: refused');
  ok((await mcp('hse_ai_' + 'x'.repeat(43), 'tools/list')).status === 401, 'unknown key: refused');
  let r = await dash('POST', '/api/ai-keys', { name: `${PREFIX} reader ${uniq()}` });
  const reader = r.json?.token;
  r = await dash('POST', '/api/ai-keys', { name: `${PREFIX} writer ${uniq()}`, canWrite: true, days: 30 });
  const writer = r.json?.token;
  const writerId = r.json?.id;
  ok(/^hse_ai_/.test(reader ?? '') && /^hse_ai_/.test(writer ?? ''), 'keys made (shown once)');
  r = await dash('POST', '/api/ai-keys', { name: `${PREFIX} forever ${uniq()}`, canWrite: true });
  ok(r.status === 400, 'a key that can change things must expire (never refused)');
  r = await dash('POST', '/api/ai-keys', { name: `${PREFIX} long ${uniq()}`, canWrite: true, days: 90 });
  ok(r.status === 400, '…and within 30 days');
  const sc = (await dash('GET', '/api/security-check')).json.issues;
  ok(sc.some((i) => i.object.startsWith('AI key') && /full rights/.test(i.problem)), 'security check lists keys that can change things');
  const stored = await db.query('SELECT token_hash FROM hse_dashboard.ai_keys WHERE id = $1', [writerId]);
  ok(stored.rows[0] && !stored.rows[0].token_hash.includes(writer), 'stored only as a hash');

  r = await mcp(reader, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hse-test', version: '1' } });
  ok(r.status === 200 && /hse-bend/.test(r.json?.result?.serverInfo?.name ?? ''), 'MCP handshake works');
  const readTools = (await mcp(reader, 'tools/list')).json?.result?.tools?.map((t) => t.name) ?? [];
  const writeTools = (await mcp(writer, 'tools/list')).json?.result?.tools?.map((t) => t.name) ?? [];
  ok(readTools.includes('query') && !readTools.includes('execute_sql') && !readTools.includes('deploy_function'), `read-only key: no change tools (${readTools.length} tools)`);
  ok(writeTools.includes('execute_sql') && writeTools.includes('deploy_function'), 'change key: has execute_sql and deploy_function');

  section('AI access · reading');
  await db.query(`CREATE TABLE public.hse_test_ai (id serial PRIMARY KEY, note text); INSERT INTO public.hse_test_ai (note) VALUES ('hello')`);
  let t = await call(reader, 'list_tables');
  ok(t.data?.some?.((x) => x.name === 'hse_test_ai'), 'list_tables');
  t = await call(reader, 'describe_table', { table: 'hse_test_ai' });
  ok(t.data?.columns?.some((c) => c.name === 'note') && t.data?.rls === true, 'describe_table');
  t = await call(reader, 'query', { sql: 'select note from public.hse_test_ai' });
  ok(t.data?.rows?.[0]?.note === 'hello', 'query reads app data (all rows, like the owner)');
  t = await call(reader, 'query', { sql: "insert into public.hse_test_ai (note) values ('x')" });
  ok(t.error, 'query can’t write');
  t = await call(reader, 'query', { sql: 'select encrypted_password from auth.users limit 1' });
  ok(t.error && /permission denied/.test(t.text), 'password hashes are out of reach');
  t = await call(reader, 'query', { sql: 'select * from hse_dashboard.admins' });
  ok(t.error, "the dashboard's own tables are out of reach");
  t = await call(reader, 'query', { sql: "select pg_read_file('/etc/hostname')" });
  ok(t.error && /permission denied/.test(t.text), 'server files are out of reach');
  t = await call(reader, 'query', { sql: "select 1; drop table public.hse_test_ai" });
  const still = await db.query(`SELECT to_regclass('public.hse_test_ai') AS t`);
  ok(t.error && still.rows[0].t !== null, 'a second statement is refused');
  t = await call(reader, 'query', { sql: "select set_config('role', 'postgres', true)" });
  ok(t.error, "can't switch to the database owner");
  t = await call(reader, 'security_check');
  ok(Array.isArray(t.data), 'security_check');
  t = await call(reader, 'list_access_rules');
  ok(Array.isArray(t.data?.tables), 'list_access_rules');
  t = await call(reader, 'get_project');
  ok(t.data?.anonKey === env.anon && !t.text.includes(env.service), 'get_project: public key yes, service key never');

  section('AI access · changing (change key only)');
  t = await call(reader, 'execute_sql', { sql: 'select 1' });
  ok(t.error, 'read-only key: execute_sql unknown');
  t = await call(writer, 'execute_sql', { sql: `ALTER TABLE public.hse_test_ai ADD COLUMN done boolean DEFAULT false; UPDATE public.hse_test_ai SET done = true` });
  const col = await db.query(`SELECT done FROM public.hse_test_ai`);
  ok(!t.error && col.rows[0]?.done === true, `execute_sql changes the database (${t.data?.commands?.join(', ')})`);
  t = await call(writer, 'execute_sql', { sql: `ALTER TABLE public.hse_test_ai ADD COLUMN y int; SELECT 1/0` });
  const y = await db.query(`SELECT 1 FROM information_schema.columns WHERE table_name = 'hse_test_ai' AND column_name = 'y'`);
  ok(t.error && y.rowCount === 0, 'an error undoes the whole change');
  const fn = `${PREFIX}-ai-${uniq()}`;
  t = await call(writer, 'deploy_function', { name: fn, source: 'export default () => new Response("from AI")' });
  ok(!t.error && t.data?.version === 1, 'deploy_function: live as v1');
  t = await call(writer, 'deploy_function', { name: fn, source: 'export default ( => broken' });
  ok(t.error && /Not deployed/.test(t.text), 'broken code is not deployed');
  t = await call(reader, 'get_function', { name: fn });
  ok(/from AI/.test(t.data?.liveSource ?? ''), 'get_function shows the live code');

  section('AI access · log and revoke');
  r = await dash('GET', '/api/activity');
  ok(r.json?.events?.some((e) => e.action === 'ai_execute_sql' && e.target.includes('writer')), 'every AI action is in the activity log');
  await dash('DELETE', `/api/ai-keys/${writerId}`);
  ok((await mcp(writer, 'tools/list')).status === 401, 'revoked key stops working at once');
  await db.query(`UPDATE hse_dashboard.ai_keys SET expires_at = now() - interval '1 minute' WHERE token_hash = encode(sha256($1::bytea), 'hex')`, [reader]);
  ok((await mcp(reader, 'tools/list')).status === 401, 'expired key stops working');
}
