// Table grid (dashboard): edit one cell in place, and download rows as CSV (search, sort, formula safety).
import { dash, db, ok, section, uniq } from './lib.mjs';

export default async function () {
  const t = `hse_test_grid_${uniq().replace(/[^a-z0-9]/g, '')}`;
  await dash('POST', '/api/tables', {
    name: t,
    columns: [
      { name: 'name', type: 'text' },
      { name: 'qty', type: 'int4' },
      { name: 'paid', type: 'bool' },
      { name: 'meta', type: 'jsonb' },
    ],
  });
  await db.query(
    `INSERT INTO public.${t} (name, qty, paid, meta) VALUES
      ('Alpha', 1, true, '{"a":1}'), ('=HYPERLINK("http://x")', -5, false, null),
      ('say "hi", ok', 3, null, '{"b":[1,2]}'), ('سارة', 4, true, null), ('+cmd', 5, false, null)`,
  );
  const id = async (name) => (await db.query(`SELECT id FROM public.${t} WHERE name = $1`, [name])).rows[0].id;

  try {
    section('Grid · edit a cell');
    let r = await dash('PATCH', `/api/tables/${t}/rows`, { pk: { id: await id('Alpha') }, values: { qty: '42' } });
    ok(r.status === 200, 'number cell saved');
    r = await dash('PATCH', `/api/tables/${t}/rows`, { pk: { id: await id('Alpha') }, values: { meta: { edited: true } } });
    ok(r.status === 200, 'JSON cell saved');
    r = await dash('PATCH', `/api/tables/${t}/rows`, { pk: { id: await id('Alpha') }, values: { paid: null } });
    ok(r.status === 200, 'cell cleared to NULL');
    const row = (await db.query(`SELECT qty, paid, meta FROM public.${t} WHERE name = 'Alpha'`)).rows[0];
    ok(row.qty === 42 && row.paid === null && row.meta.edited === true, 'database has the edited values');
    r = await dash('PATCH', `/api/tables/${t}/rows`, { pk: { id: await id('Alpha') }, values: { qty: 'abc' } });
    ok(r.status >= 400 && r.status < 500, `bad value refused with a clear error (${r.status})`);

    section('Grid · download CSV');
    r = await dash('GET', `/api/tables/${t}/export?orderBy=qty&dir=asc`);
    ok(r.status === 200 && /text\/csv/.test(r.headers['content-type']), 'CSV returned');
    ok(/attachment; filename="hse_test_grid_[a-z0-9]+-\d{4}-\d\d-\d\d\.csv"/.test(r.headers['content-disposition'] ?? ''), 'downloads as a dated file');
    ok(r.headers['cache-control'] === 'no-store', 'not cached');
    const lines = r.text.replace(/^﻿/, '').trim().split('\r\n');
    ok(r.text.startsWith('﻿'), 'UTF-8 mark so Excel shows Arabic right');
    ok(['id', 'name', 'qty', 'paid', 'meta'].every((c) => lines[0].split(',').includes(c)), `header row has every column (${lines[0]})`);
    ok(lines.length === 6, `all rows exported (${lines.length - 1})`);
    ok(lines[1].includes(',-5,'), 'negative numbers kept as numbers (sorted first)');
    ok(lines.some((l) => l.includes(`"'=HYPERLINK(""http://x"")"`)), 'formula text defused and quoted');
    ok(lines.some((l) => l.includes(",'+cmd,")), '"+" text defused');
    ok(lines.some((l) => l.includes('"say ""hi"", ok"')), 'quotes and commas escaped');
    ok(lines.some((l) => l.includes('"{""b"":[1,2]}"')), 'JSON written as JSON');
    ok(lines.some((l) => l.includes('سارة')), 'Arabic kept');
    r = await dash('GET', `/api/tables/${t}/export?q=${encodeURIComponent('سارة')}`);
    ok(r.text.trim().split('\r\n').length === 2, 'only rows matching the search');
    r = await dash('GET', `/api/tables/${t}/export?orderBy=${encodeURIComponent('qty; drop table x')}`);
    ok(r.status === 200, 'unknown sort column ignored safely');
    r = await dash('GET', `/api/tables/pg_authid/export`);
    ok(r.status === 404 || r.status === 400, 'system tables cannot be exported');
    r = await dash('GET', `/api/tables/${t}/export`, undefined, { cookie: null });
    ok(r.status === 401, 'needs a dashboard login');
    const log = await db.query(`SELECT 1 FROM hse_dashboard.activity WHERE action = 'table_exported' AND target LIKE $1`, [`${t}%`]);
    ok(log.rowCount >= 1, 'export recorded in the activity log');
  } finally {
    await db.query(`DROP TABLE IF EXISTS public.${t}`);
  }
}
