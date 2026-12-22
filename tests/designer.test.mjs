// Table editor (dashboard): create with description / links / realtime, edit in one transaction,
// search and sort rows, and the status bar.
import { dash, db, makeUser, ok, section, uniq } from './lib.mjs';

export default async function () {
  const id = uniq().replace(/[^a-z0-9]/g, '');
  const parent = `hse_test_cust_${id}`;
  const child = `hse_test_ord_${id}`;

  section('Table editor · create');
  let r = await dash('POST', '/api/tables', { name: parent, columns: [{ name: 'name', type: 'text', nullable: false }, { name: 'code', type: 'text', unique: true }] });
  ok(r.status === 200, 'first table created');
  r = await dash('POST', '/api/tables', {
    name: child,
    description: 'Orders · طلبات',
    realtime: true,
    access: 'owner_all',
    withOwner: true,
    columns: [
      { name: 'customer_id', type: 'int8', references: { table: parent, column: 'id', onDelete: 'cascade' } },
      { name: 'total', type: 'numeric', nullable: false, default: { kind: 'value', value: '0' } },
      { name: 'status', type: 'text', default: { kind: 'value', value: 'new' } },
    ],
  });
  ok(r.status === 200, 'table with a description, realtime, owner rule and a link created');
  let d = (await dash('GET', `/api/tables/${child}`)).json;
  ok(d.description === 'Orders · طلبات', 'description saved (Arabic kept)');
  ok(d.realtime === true, 'realtime on from the start');
  ok(d.policies.some((p) => p.name === 'Owners manage their own rows'), 'owner rule added');
  const fk = d.foreignKeys.find((f) => f.column === 'customer_id');
  ok(fk && fk.table === parent && fk.refColumn === 'id' && fk.onDelete === 'cascade', `link to ${parent}.id (on delete ${fk?.onDelete})`);
  ok(d.foreignKeys.some((f) => f.column === 'user_id' && f.table === 'auth.users'), 'user_id linked to the users');
  ok((await dash('GET', `/api/tables/${parent}`)).json.columns.find((c) => c.name === 'code')?.unique === true, 'unique column shown as unique');
  r = await dash('POST', '/api/tables', { name: `hse_test_bad_${id}`, columns: [{ name: 'x', type: 'int8', references: { table: 'pg_authid', column: 'oid' } }] });
  ok(r.status === 400, 'link to a non-app table refused');
  r = await dash('POST', '/api/tables', { name: `hse_test_bad2_${id}`, columns: [{ name: 'x', type: 'uuid', references: { table: 'auth.users', column: 'email' } }] });
  ok(r.status === 400, 'users can only be linked by id');

  section('Table editor · search and sort');
  await db.query(`INSERT INTO public.${parent} (name, code) VALUES ('Alpha', 'A1'), ('Beta 100%', 'B2'), ('سارة', 'C3')`);

  section('Table editor · choosing a linked row');
  const person = await makeUser('link');
  r = await dash('GET', `/api/tables/${child}/links/user_id?q=${encodeURIComponent(person.email)}`);
  ok(r.json.table === 'auth.users' && r.json.rows.length === 1 && r.json.rows[0].value === person.id && r.json.rows[0].label === person.email, 'users are found by email');
  ok(!JSON.stringify(r.json).includes('password'), 'only the id and email are sent');
  r = await dash('GET', `/api/tables/${child}/links/user_id?q=${person.id}`);
  ok(r.json.rows[0]?.label === person.email, 'users are found by id');
  r = await dash('GET', `/api/tables/${child}/links/customer_id`);
  ok(r.json.rows.some((x) => x.label === 'سارة') && r.json.more === false, 'rows of a linked table are listed by name');
  r = await dash('GET', `/api/tables/${child}/links/customer_id?q=${encodeURIComponent('%')}`);
  ok(r.json.rows.length === 1 && r.json.rows[0].label === 'Beta 100%', '"%" is searched as text');
  r = await dash('GET', `/api/tables/${child}/links/total`);
  ok(r.status === 404, 'a column without a link has nothing to choose');
  r = await dash('GET', `/api/tables/${parent}/rows?q=beta`);
  ok(r.json.total === 1 && r.json.rows[0].name === 'Beta 100%', 'search finds rows (any column, any case)');
  r = await dash('GET', `/api/tables/${parent}/rows?q=${encodeURIComponent('%')}`);
  ok(r.json.total === 1, '"%" is searched as text, not a wildcard');
  r = await dash('GET', `/api/tables/${parent}/rows?q=${encodeURIComponent('سارة')}`);
  ok(r.json.total === 1, 'Arabic search works');
  r = await dash('GET', `/api/tables/${parent}/rows?orderBy=name&dir=desc`);
  ok(r.json.rows[0].name === 'سارة' && r.json.rows.at(-1).name === 'Alpha', 'sorted by a column, descending');
  r = await dash('GET', `/api/tables/${parent}/rows?orderBy=${encodeURIComponent('name; drop table x')}`);
  ok(r.status === 200, 'unknown sort column ignored safely');

  section('Table editor · edit in one go');
  r = await dash('PATCH', `/api/tables/${child}`, {
    ops: [
      { op: 'drop_fk', name: fk.name },
      { op: 'rename_column', from: 'status', to: 'state' },
      { op: 'set_required', name: 'state', required: true },
      { op: 'set_default', name: 'state', default: { kind: 'value', value: 'open' } },
      { op: 'set_unique', name: 'total', unique: true },
      { op: 'add_column', column: { name: 'paid_at', type: 'timestamptz', default: { kind: 'now' } } },
      { op: 'add_fk', column: 'customer_id', references: { table: parent, column: 'id', onDelete: 'set null' } },
      { op: 'comment', text: 'Store orders' },
      { op: 'rename_table', to: `${child}_v2` },
    ],
  });
  ok(r.status === 200 && r.json.name === `${child}_v2`, 'renamed, columns changed, link changed — one save');
  d = (await dash('GET', `/api/tables/${child}_v2`)).json;
  const col = (n) => d.columns.find((c) => c.name === n);
  ok(col('state') && !col('state').nullable && /open/.test(col('state').default), 'column renamed, now required, new default');
  ok(col('total').unique === true, 'unique added');
  ok(col('paid_at') && /now\(\)/.test(col('paid_at').default), 'new column added');
  ok(d.foreignKeys.find((f) => f.column === 'customer_id')?.onDelete === 'set null', 'link replaced (on delete: set null)');
  ok(d.description === 'Store orders', 'description changed');
  ok(d.realtime === true && d.policies.length === 1, 'realtime and rules kept after the rename');

  const before = JSON.stringify(d.columns);
  r = await dash('PATCH', `/api/tables/${child}_v2`, { ops: [{ op: 'set_unique', name: 'total', unique: false }, { op: 'rename_column', from: 'nope', to: 'x' }] });
  ok(r.status === 400, 'a change that fails is refused…');
  ok(JSON.stringify((await dash('GET', `/api/tables/${child}_v2`)).json.columns) === before, '…and nothing of that save is kept');
  r = await dash('PATCH', `/api/tables/${child}_v2`, { ops: [{ op: 'drop_column', name: 'id' }] });
  ok(r.status === 400, "the primary key can't be deleted");
  r = await dash('PATCH', `/api/tables/${child}_v2`, { ops: [{ op: 'rename_table', to: 'Bad Name' }] });
  ok(r.status === 400, 'bad table name refused');
  r = await dash('PATCH', `/api/tables/${child}_v2`, { ops: [{ op: 'run_sql', sql: 'select 1' }] });
  ok(r.status === 400, 'unknown change refused');
  r = await dash('PATCH', `/api/tables/${child}_v2`, { ops: [{ op: 'set_default', name: 'state', default: { kind: 'value', value: "x'); drop table users; --" } }] });
  ok(r.status === 200 && (await db.query(`SELECT to_regclass('auth.users') IS NOT NULL AS ok`)).rows[0].ok, 'default values are quoted (no SQL injection)');
  r = await dash('PATCH', `/api/tables/${child}_v2`, { ops: [{ op: 'set_unique', name: 'total', unique: false }, { op: 'drop_column', name: 'paid_at' }] });
  const after = (await dash('GET', `/api/tables/${child}_v2`)).json;
  ok(r.status === 200 && !after.columns.some((c) => c.name === 'paid_at') && after.columns.find((c) => c.name === 'total').unique === false, 'unique removed, column deleted');
  const log = await db.query(`SELECT 1 FROM hse_dashboard.activity WHERE action = 'table_edited' AND target LIKE $1`, [`%${child}%`]);
  ok(log.rowCount > 0, 'edits are in the activity log');

  section('Status bar');
  r = await dash('GET', '/api/status');
  ok(r.status === 200 && r.json.product?.name === 'HSE - BEnd' && /^\d+\.\d+\.\d+$/.test(r.json.product.version), `product name and version (${r.json.product?.name} ${r.json.product?.version})`);
  ok(typeof r.json.project === 'string' && r.json.services.total >= 9 && typeof r.json.dbSize === 'number', `project, services (${r.json.services.up}/${r.json.services.total}), database size`);
  ok('problems' in r.json.alerts, 'alert count');
  r = await dash('GET', '/api/status', undefined, { cookie: null });
  ok(r.status === 401, 'needs a dashboard sign-in');

  section('About · newer version check');
  r = await dash('GET', '/api/updates');
  ok(r.status === 200 && /^\d+\.\d+\.\d+$/.test(r.json.current) && typeof r.json.available === 'boolean', `answers with this version (${r.json.current}), newer: ${r.json.available}`);
  r = await dash('GET', '/api/updates', undefined, { cookie: null });
  ok(r.status === 401, 'needs a dashboard sign-in');

  section('Table editor · change a column type');
  const tt = `hse_test_types_${id}`;
  r = await dash('POST', '/api/tables', {
    name: tt,
    columns: [
      { name: 'qty', type: 'text', default: { kind: 'value', value: '1' } },
      { name: 'note', type: 'text' },
      { name: 'tags', type: 'text[]' },
      { name: 'price', type: 'numeric' },
      { name: 'ip', type: 'inet' },
    ],
  });
  ok(r.status === 200, 'table with list, IP and decimal types created');
  await db.query(`INSERT INTO public.${tt} (qty, note, tags, price) VALUES ('5', 'hello', '{a,b}', 12.5), ('7', '42', '{c}', 3)`);
  r = await dash('PATCH', `/api/tables/${tt}`, { ops: [{ op: 'set_type', name: 'qty', type: 'int8' }] });
  ok(r.status === 200, 'text → whole number when all values fit');
  let tc = (await dash('GET', `/api/tables/${tt}`)).json.columns;
  ok(tc.find((c) => c.name === 'qty').type === 'bigint', 'type is now bigint');
  ok(/^'?1'?(::bigint)?$/.test(tc.find((c) => c.name === 'qty').default ?? ''), `default kept (${tc.find((c) => c.name === 'qty').default})`);
  ok((await db.query(`SELECT sum(qty)::int AS s FROM public.${tt}`)).rows[0].s === 12, 'values converted');
  r = await dash('PATCH', `/api/tables/${tt}`, { ops: [{ op: 'rename_column', from: 'price', to: 'amount' }, { op: 'set_type', name: 'note', type: 'int4' }] });
  ok(r.status === 400 && /Nothing was changed/.test(r.json?.error ?? ''), 'a value that does not fit → refused with a clear message');
  tc = (await dash('GET', `/api/tables/${tt}`)).json.columns;
  ok(tc.some((c) => c.name === 'price') && tc.find((c) => c.name === 'note').type === 'text', 'and nothing else in that save changed');
  r = await dash('PATCH', `/api/tables/${tt}`, { ops: [{ op: 'set_type', name: 'tags', type: 'jsonb' }] });
  ok(r.status === 400, 'a list cannot be forced into JSON');
  r = await dash('PATCH', `/api/tables/${tt}`, { ops: [{ op: 'set_type', name: 'price', type: 'text; drop table x' }] });
  ok(r.status === 400 && /Unknown type/.test(r.json?.error ?? ''), 'unknown type refused (no SQL injection)');
  r = await dash('PATCH', `/api/tables/${tt}`, { ops: [{ op: 'set_type', name: 'id', type: 'text' }] });
  ok(r.status === 400, 'a column that numbers itself stays a whole number');
  r = await dash('PATCH', `/api/tables/${tt}`, { ops: [{ op: 'set_type', name: 'id', type: 'int4' }] });
  ok(r.status === 200, 'but can move between whole-number sizes');
  const rid = (await db.query(`SELECT id FROM public.${tt} ORDER BY id LIMIT 1`)).rows[0].id;
  r = await dash('PATCH', `/api/tables/${tt}/rows`, { pk: { id: rid }, values: { tags: '["x","y, z"]' } });
  ok(r.status === 200, 'a list can be edited as ["x","y"]');
  ok(JSON.stringify((await db.query(`SELECT tags FROM public.${tt} WHERE id = $1`, [rid])).rows[0].tags) === '["x","y, z"]', 'list saved exactly');
  await db.query(`DROP TABLE IF EXISTS public.${tt}`);
}
