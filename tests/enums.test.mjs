// Database page: enums (docs/TECHNICAL.md, Dashboard → Database). Make a list, use it as a column type, edit rows with it,
// change it, and the API (PostgREST) refuses values not in the list.
import { dash, env, ok, section, sleep, uniq } from './lib.mjs';

export default async function () {
  const id = uniq();
  const E = `hse_test_status_${id}`;
  const T = `hse_test_orders_${id}`;
  const sql = (query) => dash('POST', '/api/sql', { query });

  section('Enums · make one');
  ok((await dash('POST', '/api/enums', { name: 'text', values: ['a'] })).status === 400, 'a built-in type name is refused');
  ok((await dash('POST', '/api/enums', { name: E, values: [] })).status === 400, 'needs at least one value');
  ok((await dash('POST', '/api/enums', { name: E, values: ['a', 'a'] })).status === 400, 'no value twice');
  ok((await dash('POST', '/api/enums', { name: 'Bad Name', values: ['a'] })).status === 400, 'names are checked');
  let r = await dash('POST', '/api/enums', { name: E, values: ['pending', 'paid', 'shipped', 'مدفوع'] });
  ok(r.status === 200 && r.json?.enum?.values?.length === 4, `made (${r.json?.error ?? 'ok'})`);
  ok((await dash('POST', '/api/enums', { name: E, values: ['x'] })).status === 400, 'the same name twice is refused');
  ok((await dash('GET', '/api/enums', undefined, { cookie: null })).status === 401, 'needs signing in');

  section('Enums · as a column type');
  ok((await dash('GET', '/api/tables')).json?.enums?.includes(E), 'offered as a type in the Table Editor');
  r = await dash('POST', '/api/tables', {
    name: T,
    columns: [
      { name: 'status', type: E, nullable: false, default: { kind: 'value', value: 'pending' } },
      { name: 'note', type: 'text' },
    ],
    access: 'public_read',
  });
  ok(r.status === 200, `table with an enum column (${r.json?.error ?? 'ok'})`);
  const detail = (await dash('GET', `/api/tables/${T}`)).json;
  const col = detail?.columns?.find((c) => c.name === 'status');
  ok(col?.enum_values?.join(',') === 'pending,paid,shipped,مدفوع', 'the grid gets the list for its dropdown');
  r = await dash('POST', `/api/tables/${T}/rows`, { values: { note: 'a' } });
  ok(r.status === 200, 'a row uses the default');
  r = await dash('POST', `/api/tables/${T}/rows`, { values: { status: 'paid', note: 'b' } });
  ok(r.status === 200, 'a row with a value from the list');
  r = await dash('POST', `/api/tables/${T}/rows`, { values: { status: 'lost', note: 'c' } });
  ok(r.status === 400, 'a value not in the list is refused');
  const rows = (await dash('GET', `/api/tables/${T}/rows`)).json?.rows ?? [];
  const first = rows.find((x) => x.note === 'a');
  r = await dash('PATCH', `/api/tables/${T}/rows`, { pk: { id: first.id }, values: { status: 'مدفوع' } });
  ok(r.status === 200, 'a row changed to another value');

  // through the API (PostgREST)
  await sleep(800);
  const rest = await fetch(`${env.url}/rest/v1/${T}?select=status&order=id`, { headers: { apikey: env.anon } }).then((x) => x.json());
  ok(Array.isArray(rest) && rest[0]?.status === 'مدفوع' && rest[1]?.status === 'paid', 'apps read the values');
  const bad = await fetch(`${env.url}/rest/v1/${T}`, {
    method: 'POST',
    headers: { apikey: env.service, authorization: `Bearer ${env.service}`, 'content-type': 'application/json' },
    body: JSON.stringify({ status: 'lost' }),
  });
  ok(bad.status === 400, 'apps can\'t write a value not in the list');

  section('Enums · change the list');
  r = await dash('PATCH', `/api/enums/${E}`, { add: 'refunded', after: 'paid' });
  ok(r.status === 200, 'value added after another');
  let e = (await dash('GET', '/api/enums')).json.enums.find((x) => x.name === E);
  ok(e.values.join(',') === 'pending,paid,refunded,shipped,مدفوع', 'in the right place');
  ok((await dash('PATCH', `/api/enums/${E}`, { add: 'paid' })).status === 400, 'a value already there is refused');
  r = await dash('PATCH', `/api/enums/${E}`, { renameValue: { from: 'paid', to: 'settled' } });
  ok(r.status === 200, 'value renamed');
  const after = (await dash('GET', `/api/tables/${T}/rows`)).json?.rows?.find((x) => x.note === 'b');
  ok(after?.status === 'settled', 'rows that had it show the new name');
  ok(e.used_by.some((u) => u.table === T && u.column === 'status'), 'shows which columns use it');
  ok((await dash('DELETE', `/api/enums/${E}`)).status === 400, 'can\'t delete while a column uses it');

  section('Enums · change a column to it and back');
  r = await dash('PATCH', `/api/tables/${T}`, { ops: [{ op: 'set_type', name: 'note', type: E }] });
  ok(r.status === 400, 'text that isn\'t in the list can\'t become the enum (nothing changed)');
  await sql(`UPDATE public.${T} SET note = 'shipped'`);
  r = await dash('PATCH', `/api/tables/${T}`, { ops: [{ op: 'set_type', name: 'note', type: E }] });
  ok(r.status === 200, `text in the list becomes the enum (${r.json?.error ?? 'ok'})`);
  r = await dash('PATCH', `/api/tables/${T}`, { ops: [{ op: 'set_type', name: 'note', type: 'text' }, { op: 'set_type', name: 'status', type: 'text' }] });
  ok(r.status === 200, `and back to text (${r.json?.error ?? 'ok'})`);

  section('Enums · a column with a check list');
  const T2 = `hse_test_chk_${id}`;
  await sql(`CREATE TABLE public.${T2} (id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
    s text NOT NULL DEFAULT 'pending' CHECK (s IN ('pending','shipped')),
    n text CHECK (length(n) < 50));
    INSERT INTO public.${T2} (s, n) VALUES ('shipped', 'pending');`);
  r = await dash('PATCH', `/api/tables/${T2}`, { ops: [{ op: 'set_type', name: 's', type: E }] });
  ok(r.status === 200 && /replaced by the list/.test(r.json?.notes?.join(' ') ?? ''), `the check list is replaced by the enum (${r.json?.error ?? r.json?.notes})`);
  const chk = (await dash('GET', `/api/tables/${T2}`)).json?.columns?.find((c) => c.name === 's');
  ok(chk?.enum_values && /pending/.test(chk.default ?? ''), 'the column is the enum and keeps its default');
  r = await dash('PATCH', `/api/tables/${T2}`, { ops: [{ op: 'set_type', name: 'n', type: E }] });
  ok(r.status === 400 && /check rule/.test(r.json?.error ?? ''), 'another kind of check is explained, nothing changed');
  await dash("DELETE", `/api/tables/${T2}`, { confirm: T2 });

  r = await dash('PATCH', `/api/enums/${E}`, { rename: `${E}_x` });
  ok(r.status === 200, 'the list renamed');
  await dash("DELETE", `/api/tables/${T}`, { confirm: T });
  r = await dash('DELETE', `/api/enums/${E}_x`);
  ok(r.status === 200, `deleted once nothing uses it (${r.json?.error ?? 'ok'})`);
  ok(!(await dash('GET', '/api/enums')).json.enums.some((x) => x.name.startsWith(E)), 'gone');
}
