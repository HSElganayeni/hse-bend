// Demo projects for trying the dashboard (dev/test instances only; started by scripts/demo-projects.sh).
//
//   Demo Shop   (demo-shop  + demo-shop-dev)      products, orders, images, checkout function, webhook, job
//   Demo Notes  (demo-notes + dev + staging) notes per user, attachments, realtime, functions, job
//
// Everything goes through the dashboard's own API (as if clicked) and the project's public API.
// Safe to run again: an environment that already has its demo tables is left as it is.
// Sign-in for the demo users: see DEMO_PASSWORD below (test value, demo projects only).
import { createClient } from '@supabase/supabase-js';
import { dash, db, env, PREFIX, sleep, TEST_DOMAIN } from './lib.mjs';

const DEMO_DOMAIN = 'demo.invalid'; // ".invalid" is reserved: these addresses never receive mail
const DEMO_PASSWORD = 'Demo-password-1';

const log = (...a) => console.log(' ', ...a);
const as = (ref) => ({ headers: { 'x-hse-project': ref } });
async function must(what, p) {
  const r = await p;
  if (r.status >= 300) throw new Error(`${what}: ${r.status} ${r.json?.error ?? r.text?.slice(0, 200)}`);
  return r.json;
}

// ---------------------------------------------------------------- one environment
// The demo's own tables are example content: not recorded as changes to promote (docs/TECHNICAL.md).
const quiet = (q) => `SET hse.capture = 'off';\n${q}\n;RESET hse.capture;`;

async function seedEnv(project, envRow, spec, full) {
  const ref = envRow.ref;
  const o = as(ref);
  const tables = (await must('tables', dash('GET', '/api/tables', undefined, o))).tables ?? [];
  // a new dev/staging starts with production's tables (copied, empty): then only the data is added
  const copied = tables.some((t) => t.name === spec.marker);
  if (copied) {
    const n = await must('rows', dash('POST', '/api/sql', { query: `SELECT count(*)::int AS n FROM public.${spec.marker}` }, o));
    if (n.results?.at(-1)?.rows?.[0]?.n > 0) {
      log(`${ref}: already filled, left as it is`);
      return;
    }
  }
  log(`${ref}: filling…`);
  const service = (await must('service key', dash('POST', '/api/settings/reveal-service-key', {}, o))).serviceKey;
  const api = `${env.url}/p/${ref}`;
  const H = { apikey: service, authorization: `Bearer ${service}` };

  // users (through the project's own Auth, like an app's admin would)
  const users = [];
  for (const [i, u] of spec.users.slice(0, full ? undefined : 2).entries()) {
    const email = `${u.email}${full ? '' : `+${envRow.kind}`}@${DEMO_DOMAIN}`;
    const r = await fetch(`${api}/auth/v1/admin/users`, {
      method: 'POST',
      headers: { ...H, 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: DEMO_PASSWORD, email_confirm: true, user_metadata: { full_name: u.name } }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(`user ${email}: ${r.status} ${JSON.stringify(j)}`);
    users.push({ ...u, id: j.id, email, n: i });
  }

  // tables, rules and rows
  if (!copied) await must('schema', dash('POST', '/api/sql', { query: quiet(spec.schema) }, o));
  await must('rows', dash('POST', '/api/sql', { query: spec.rows(users, full) }, o));
  if (!copied) for (const t of spec.realtime) await must(`realtime ${t}`, dash('POST', `/api/tables/${t}/realtime`, { enabled: true }, o));

  // files
  for (const b of spec.buckets) {
    const made = await dash('POST', '/api/storage/buckets', { name: b.name, public: b.public, fileSizeLimitMb: b.limitMb ?? null, mimeTypes: b.mimeTypes ?? '' }, o);
    if (made.status !== 409) await must(`bucket ${b.name}`, Promise.resolve(made));
    // a copied environment already has the bucket rules (they are structure)
    if (!copied) for (const rule of b.rules ?? []) await must(`bucket rule ${rule}`, dash('POST', '/api/storage/policies', { bucket: b.name, template: rule }, o));
    for (const f of b.files(users, full)) {
      const r = await fetch(`${api}/storage/v1/object/${b.name}/${f.path}`, {
        method: 'POST',
        headers: { ...H, 'content-type': f.type, 'x-upsert': 'true' },
        body: f.body,
      });
      if (!r.ok) throw new Error(`upload ${b.name}/${f.path}: ${r.status} ${await r.text()}`);
    }
  }

  // functions (deployed = live), their secrets and settings
  for (const f of spec.functions) {
    await must(`function ${f.name}`, dash('POST', '/api/functions', { name: f.name, access: f.access }, o));
    for (const [key, value] of Object.entries(f.secrets ?? {})) await must(`secret ${key}`, dash('PUT', `/api/functions/${f.name}/secrets`, { key, value }, o));
    await must(`deploy ${f.name}`, dash('POST', `/api/functions/${f.name}/deploy`, { source: f.source }, o));
    if (f.serviceKey)
      await must(`settings ${f.name}`, dash('PUT', `/api/functions/${f.name}/settings`, { access: f.access, timeout_s: 30, memory_mb: 128, service_key: true }, o));
  }

  // jobs and webhooks
  for (const j of spec.jobs) await must(`job ${j.name}`, dash('POST', '/api/jobs', { timezone: 'UTC', timeout_s: 30, ...j }, o));
  for (const w of spec.webhooks) await must(`webhook ${w.name}`, dash('POST', '/api/webhooks', w, o));

  // a little activity the webhook / realtime screens can show
  if (spec.after) await must('after', dash('POST', '/api/sql', { query: quiet(spec.after(users)) }, o));
  log(`${ref}: ${users.length} users, ${spec.buckets.length} buckets, ${spec.functions.length} functions, ${spec.jobs.length} jobs, ${spec.webhooks.length} webhooks`);
}

// ---------------------------------------------------------------- the two demos
const svg = (label, color) =>
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="100%" height="100%" fill="${color}"/>` +
      `<text x="50%" y="50%" font-family="sans-serif" font-size="32" fill="#fff" text-anchor="middle" dominant-baseline="middle">${label}</text></svg>`,
  );
const q = (s) => `'${String(s).replace(/'/g, "''")}'`;

const SHOP = {
  ref: 'demo-shop',
  name: 'Demo Shop',
  extra: ['dev'],
  marker: 'products',
  users: [
    { email: 'sara', name: 'Sara Ali' },
    { email: 'omar', name: 'Omar Hassan' },
    { email: 'lina', name: 'Lina Mansour' },
    { email: 'yusuf', name: 'Yusuf Karim' },
    { email: 'maya', name: 'Maya Nasser' },
    { email: 'adam', name: 'Adam Fares' },
  ],
  schema: `
    CREATE TABLE public.categories (id serial PRIMARY KEY, name text NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE public.products (
      id serial PRIMARY KEY,
      category_id int REFERENCES public.categories(id),
      name text NOT NULL,
      description text,
      price numeric(10,2) NOT NULL CHECK (price >= 0),
      stock int NOT NULL DEFAULT 0,
      image_path text,
      active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE public.orders (
      id bigserial PRIMARY KEY,
      user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
      status text NOT NULL DEFAULT 'new' CHECK (status IN ('new','paid','shipped','cancelled')),
      total numeric(10,2) NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE public.order_items (
      id bigserial PRIMARY KEY,
      order_id bigint NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
      product_id int NOT NULL REFERENCES public.products(id),
      qty int NOT NULL CHECK (qty > 0),
      price numeric(10,2) NOT NULL);
    CREATE TABLE public.order_log (id bigserial PRIMARY KEY, order_id bigint, note text, created_at timestamptz NOT NULL DEFAULT now());
    COMMENT ON TABLE public.products IS 'What the shop sells (anyone can read active products)';
    COMMENT ON TABLE public.orders IS 'Each customer sees only their own orders';
    CREATE VIEW public.sales_by_category WITH (security_invoker = true) AS
      SELECT c.name AS category, count(i.id) AS items_sold, coalesce(sum(i.qty * i.price), 0) AS revenue
        FROM public.categories c LEFT JOIN public.products p ON p.category_id = c.id LEFT JOIN public.order_items i ON i.product_id = p.id
       GROUP BY c.name;

    ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.products ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.order_log ENABLE ROW LEVEL SECURITY;
    GRANT SELECT ON public.categories, public.products TO anon, authenticated;
    GRANT SELECT, INSERT, UPDATE ON public.orders, public.order_items TO authenticated;
    GRANT USAGE ON SEQUENCE public.orders_id_seq, public.order_items_id_seq TO authenticated;
    CREATE POLICY "anyone reads categories" ON public.categories FOR SELECT TO anon, authenticated USING (true);
    CREATE POLICY "anyone reads active products" ON public.products FOR SELECT TO anon, authenticated USING (active);
    CREATE POLICY "own orders" ON public.orders FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
    CREATE POLICY "items of own orders" ON public.order_items FOR ALL TO authenticated
      USING (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = order_id AND o.user_id = auth.uid()))
      WITH CHECK (EXISTS (SELECT 1 FROM public.orders o WHERE o.id = order_id AND o.user_id = auth.uid()));`,
  rows(users, full) {
    const cats = ['Coffee', 'Tea', 'Mugs', 'Gifts'];
    const products = [
      ['Coffee', 'Ethiopian beans 250 g', 'Bright and fruity, light roast', 12.5, 40],
      ['Coffee', 'Colombian beans 1 kg', 'Chocolate notes, medium roast', 38, 15],
      ['Coffee', 'Espresso blend 500 g', 'Dark roast for espresso machines', 21, 0],
      ['Tea', 'Green tea 100 g', 'Japanese sencha', 9.75, 60],
      ['Tea', 'Mint tea 50 bags', 'Fresh Moroccan mint', 6.5, 120],
      ['Mugs', 'Stoneware mug', 'Handmade, 350 ml', 18, 25],
      ['Mugs', 'Travel cup', 'Keeps drinks hot for 6 hours', 24.9, 30],
      ['Gifts', 'Tasting box', 'Four coffees to try', 45, 10],
    ].slice(0, full ? undefined : 3);
    let sql = `INSERT INTO public.categories (name) VALUES ${cats.map((c) => `(${q(c)})`).join(',')};\n`;
    sql += `INSERT INTO public.products (category_id, name, description, price, stock, image_path) VALUES ${products
      .map(
        ([c, n, d, p, s], i) =>
          `((SELECT id FROM public.categories WHERE name = ${q(c)}), ${q(n)}, ${q(d)}, ${p}, ${s}, ${q(`p${i + 1}.svg`)})`,
      )
      .join(',')};\n`;
    const statuses = ['paid', 'shipped', 'new', 'paid', 'cancelled', 'shipped'];
    users.forEach((u, i) => {
      for (let k = 0; k < (full ? 1 + (i % 3) : 1); k++) {
        const a = ((i + k) % products.length) + 1;
        const b = ((i + k + 3) % products.length) + 1;
        sql += `WITH o AS (INSERT INTO public.orders (user_id, status, created_at) VALUES (${q(u.id)}, ${q(statuses[(i + k) % statuses.length])}, now() - interval '${i * 2 + k} days') RETURNING id)
          INSERT INTO public.order_items (order_id, product_id, qty, price)
          SELECT o.id, p.id, x.qty, p.price FROM o, (VALUES (${a}, ${1 + (k % 2)}), (${b}, 1)) AS x(pid, qty) JOIN public.products p ON p.id = x.pid;\n`;
      }
    });
    sql += `UPDATE public.orders o SET total = (SELECT coalesce(sum(qty * price), 0) FROM public.order_items i WHERE i.order_id = o.id);`;
    return sql;
  },
  realtime: ['orders'],
  buckets: [
    {
      name: 'product-images',
      public: true,
      limitMb: 5,
      mimeTypes: 'image/*',
      files: (_u, full) =>
        ['#6b4f3a', '#3f6b4f', '#4f5b8a', '#8a4f6b', '#6b6b3f', '#3f6b6b', '#5b3f6b', '#8a6b3f']
          .slice(0, full ? undefined : 3)
          .map((c, i) => ({ path: `p${i + 1}.svg`, type: 'image/svg+xml', body: svg(`Product ${i + 1}`, c) })),
    },
    {
      name: 'receipts',
      public: false,
      rules: ['user_folder'],
      files: (users) =>
        users.slice(0, 3).map((u) => ({
          path: `${u.id}/receipt-1.txt`,
          type: 'text/plain',
          body: Buffer.from(`Demo Shop receipt\nCustomer: ${u.name}\nThank you for your order.\n`),
        })),
    },
  ],
  functions: [
    {
      name: 'catalog',
      access: 'api_key',
      secrets: { STORE_NAME: 'Demo Shop' },
      source: `// GET or POST /functions/v1/catalog — the active products, cheapest first.
import { createClient } from 'npm:@supabase/supabase-js@2';

Deno.serve(async () => {
  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!);
  const { data, error } = await supabase.from('products').select('id, name, price, stock').order('price');
  if (error) return Response.json({ error: error.message }, { status: 500 });
  return Response.json({ store: Deno.env.get('STORE_NAME'), products: data });
});
`,
    },
    {
      name: 'order-notify',
      access: 'signed_in',
      serviceKey: true,
      source: `// Called by the "new order" webhook: writes a line to order_log.
import { createClient } from 'npm:@supabase/supabase-js@2';

Deno.serve(async (req: Request) => {
  const event = await req.json().catch(() => ({}));
  const order = event.record ?? {};
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  await admin.from('order_log').insert({ order_id: order.id ?? null, note: \`\${event.type ?? 'event'}: order \${order.id} is \${order.status}\` });
  return Response.json({ ok: true });
});
`,
    },
  ],
  jobs: [
    {
      name: 'cancel-old-unpaid-orders',
      schedule: '0 3 * * *',
      action: 'sql',
      sql: `UPDATE public.orders SET status = 'cancelled' WHERE status = 'new' AND created_at < now() - interval '7 days';`,
    },
  ],
  webhooks: [{ name: 'new-order', table_name: 'orders', events: ['INSERT', 'UPDATE'], target: 'function', function_name: 'order-notify' }],
  after: (users) => `INSERT INTO public.orders (user_id, status, total) VALUES (${q(users[0].id)}, 'new', 0);`,
};

const NOTES = {
  ref: 'demo-notes',
  name: 'Demo Notes',
  extra: ['dev', 'staging'],
  marker: 'notes',
  users: [
    { email: 'hana', name: 'Hana Saleh' },
    { email: 'karim', name: 'Karim Aziz' },
    { email: 'noor', name: 'Noor Haddad' },
    { email: 'zaid', name: 'Zaid Rami' },
  ],
  schema: `
    CREATE TABLE public.profiles (
      id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
      display_name text, bio text, avatar_path text, updated_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE public.notes (
      id bigserial PRIMARY KEY,
      user_id uuid NOT NULL DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE CASCADE,
      title text NOT NULL,
      body text,
      tags text[] NOT NULL DEFAULT '{}',
      pinned boolean NOT NULL DEFAULT false,
      data jsonb NOT NULL DEFAULT '{}',
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now());
    CREATE INDEX notes_user_idx ON public.notes (user_id, updated_at DESC);
    CREATE TABLE public.note_shares (
      note_id bigint REFERENCES public.notes(id) ON DELETE CASCADE,
      shared_with uuid REFERENCES auth.users(id) ON DELETE CASCADE,
      PRIMARY KEY (note_id, shared_with));
    CREATE TABLE public.daily_stats (day date PRIMARY KEY, notes int NOT NULL, users int NOT NULL);
    COMMENT ON TABLE public.notes IS 'Each user sees their own notes and the ones shared with them';

    ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.note_shares ENABLE ROW LEVEL SECURITY;
    ALTER TABLE public.daily_stats ENABLE ROW LEVEL SECURITY;
    GRANT SELECT, INSERT, UPDATE ON public.profiles TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.notes, public.note_shares TO authenticated;
    GRANT USAGE ON SEQUENCE public.notes_id_seq TO authenticated;
    CREATE POLICY "profiles are visible to signed-in users" ON public.profiles FOR SELECT TO authenticated USING (true);
    CREATE POLICY "own profile" ON public.profiles FOR ALL TO authenticated USING (id = auth.uid()) WITH CHECK (id = auth.uid());
    CREATE POLICY "own notes" ON public.notes FOR ALL TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
    -- (a helper outside the API, so the two rules below don't check each other in a loop)
    CREATE SCHEMA IF NOT EXISTS private;
    GRANT USAGE ON SCHEMA private TO authenticated;
    CREATE FUNCTION private.shared_with_me(nid bigint) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
      AS $$ SELECT EXISTS (SELECT 1 FROM public.note_shares WHERE note_id = nid AND shared_with = auth.uid()) $$;
    GRANT EXECUTE ON FUNCTION private.shared_with_me(bigint) TO authenticated;
    CREATE POLICY "notes shared with me" ON public.notes FOR SELECT TO authenticated USING (private.shared_with_me(id));
    CREATE POLICY "share own notes" ON public.note_shares FOR ALL TO authenticated
      USING (EXISTS (SELECT 1 FROM public.notes n WHERE n.id = note_id AND n.user_id = auth.uid()))
      WITH CHECK (EXISTS (SELECT 1 FROM public.notes n WHERE n.id = note_id AND n.user_id = auth.uid()));`,
  rows(users, full) {
    const samples = [
      ['Shopping list', 'Milk, eggs, bread, coffee', ['home'], true],
      ['Meeting notes', 'Agreed: launch on Monday. Ask design for the icons.', ['work'], false],
      ['Book ideas', 'A story about a lighthouse keeper', ['ideas', 'writing'], false],
      ['Workout plan', 'Mon: run 5 km · Wed: swim · Fri: gym', ['health'], true],
      ['Recipes to try', 'Lentil soup, shakshuka, kunafa', ['home', 'food'], false],
    ];
    let sql = `INSERT INTO public.profiles (id, display_name, bio) VALUES ${users
      .map((u) => `(${q(u.id)}, ${q(u.name)}, ${q(`Hi, I'm ${u.name.split(' ')[0]}`)})`)
      .join(',')};\n`;
    const rows = [];
    users.forEach((u, i) =>
      samples.slice(0, full ? 2 + (i % 4) : 2).forEach(([t, b, tags, pin], k) =>
        rows.push(
          `(${q(u.id)}, ${q(t)}, ${q(b)}, ARRAY[${tags.map(q).join(',')}]::text[], ${pin}, ${q(JSON.stringify({ color: ['yellow', 'blue', 'green'][k % 3] }))}::jsonb, now() - interval '${i + k} hours')`,
        ),
      ),
    );
    sql += `INSERT INTO public.notes (user_id, title, body, tags, pinned, data, updated_at) VALUES ${rows.join(',')};\n`;
    if (users.length > 1)
      sql += `INSERT INTO public.note_shares (note_id, shared_with) SELECT id, ${q(users[1].id)} FROM public.notes WHERE user_id = ${q(users[0].id)} LIMIT 1;\n`;
    sql += `INSERT INTO public.daily_stats SELECT current_date - d, 3 + d * 2, 1 + d FROM generate_series(0, 6) d;`;
    return sql;
  },
  realtime: ['notes'],
  buckets: [
    {
      name: 'attachments',
      public: false,
      limitMb: 10,
      rules: ['user_folder'],
      files: (users, full) =>
        users.slice(0, full ? 3 : 1).flatMap((u) => [
          { path: `${u.id}/todo.txt`, type: 'text/plain', body: Buffer.from(`${u.name}'s to-do\n- try the demo\n- upload a file\n`) },
          { path: `${u.id}/sketch.svg`, type: 'image/svg+xml', body: svg(u.name.split(' ')[0], '#4f5b8a') },
        ]),
    },
    {
      name: 'avatars',
      public: true,
      limitMb: 2,
      mimeTypes: 'image/*',
      files: (users) => users.map((u, i) => ({ path: `${u.id}.svg`, type: 'image/svg+xml', body: svg(u.name[0], ['#8a4f6b', '#3f6b4f', '#6b4f3a', '#3f6b6b'][i % 4]) })),
    },
  ],
  functions: [
    {
      name: 'note-count',
      access: 'signed_in',
      source: `// POST /functions/v1/note-count — how many notes the signed-in user has (their access rules apply).
import { createClient } from 'npm:@supabase/supabase-js@2';

Deno.serve(async (req: Request) => {
  const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
  });
  const { count, error } = await supabase.from('notes').select('*', { count: 'exact', head: true });
  if (error) return Response.json({ error: error.message }, { status: 400 });
  return Response.json({ notes: count });
});
`,
    },
    {
      name: 'hello',
      access: 'public',
      source: `// A public function: no key needed. POST {"name":"Sara"}.
Deno.serve(async (req: Request) => {
  const { name } = await req.json().catch(() => ({ name: 'world' }));
  return Response.json({ message: \`Hello \${name}!\`, at: new Date().toISOString() });
});
`,
    },
  ],
  jobs: [
    {
      name: 'daily-stats',
      schedule: '5 0 * * *',
      action: 'sql',
      sql: `INSERT INTO public.daily_stats SELECT current_date, (SELECT count(*) FROM public.notes), (SELECT count(*) FROM auth.users)
            ON CONFLICT (day) DO UPDATE SET notes = EXCLUDED.notes, users = EXCLUDED.users;`,
    },
    { name: 'hourly-hello', schedule: '0 * * * *', action: 'function', function_name: 'hello', body: '{"name":"scheduler"}' },
  ],
  webhooks: [],
};


// ---------------------------------------------------------------- quick check that the demo works
async function check(spec, envRow, full) {
  const ref = envRow.ref;
  const o = as(ref);
  const anon = (await must('settings', dash('GET', '/api/settings', undefined, o))).anonKey;
  const url = `${env.url}/p/${ref}`;
  const email = `${spec.users[0].email}${full ? '' : `+${envRow.kind}`}@${DEMO_DOMAIN}`;
  const sb = createClient(url, anon, { auth: { persistSession: false, autoRefreshToken: false } });
  const res = [];
  const t = (cond, msg) => res.push(`${cond ? '✓' : '✗'} ${msg}`);
  const { data: s, error } = await sb.auth.signInWithPassword({ email, password: DEMO_PASSWORD });
  t(!error && s?.session, `sign-in works (${error?.message ?? 'ok'})`);
  if (spec === SHOP) {
    const { data: mine } = await sb.from('orders').select('user_id');
    t(mine?.length > 0 && mine.every((r) => r.user_id === s.user.id), `a customer sees only their orders (${mine?.length})`);
    const cat = await fetch(`${url}/functions/v1/catalog`, { method: 'POST', headers: { apikey: anon, authorization: `Bearer ${anon}` } }).then((r) => r.json());
    t(cat?.store === 'Demo Shop' && cat.products?.length > 0, 'catalog function + its secret');
    let logged = 0;
    for (let i = 0; i < 30 && !logged; i++) {
      await sleep(1000);
      const r = await dash('POST', '/api/sql', { query: 'SELECT count(*)::int AS n FROM public.order_log' }, o);
      logged = r.json?.results?.[0]?.rows?.[0]?.n ?? 0;
    }
    t(logged > 0, 'new order → webhook → function wrote to order_log');
  } else {
    const { data: notes } = await sb.from('notes').select('user_id');
    t(notes?.length > 0, `notes visible to their owner (${notes?.length})`);
    const n = await sb.functions.invoke('note-count');
    t(typeof n.data?.notes === 'number', `note-count function as the user (${n.data?.notes})`);
    const h = await fetch(`${url}/functions/v1/hello`, { method: 'POST', body: '{"name":"demo"}' }).then((r) => r.json());
    t(h?.message === 'Hello demo!', 'public hello function');
  }
  const pic = spec === SHOP ? 'product-images/p1.svg' : `avatars/${s?.user?.id}.svg`;
  const img = await fetch(`${url}/storage/v1/object/public/${pic}`);
  t(img.ok && (await img.text()).startsWith('<svg'), 'public picture opens by its link');
  const priv = await fetch(`${url}/storage/v1/object/public/${spec === SHOP ? 'receipts' : 'attachments'}/x`);
  t(!priv.ok, 'private bucket has no public link');
  await sb.auth.signOut();
  log(`${ref}: ${res.join(' · ')}`);
  return res.every((r) => r.startsWith('✓'));
}

// ---------------------------------------------------------------- main
async function main() {
  console.log('Demo projects');
  for (const spec of [SHOP, NOTES]) {
    let list = (await must('projects', dash('GET', '/api/projects'))).projects;
    if (!list.some((p) => p.ref === spec.ref)) {
      log(`creating ${spec.name} (${spec.ref} + ${spec.extra.join(', ')}) — up to a minute per environment…`);
      await must(`create ${spec.ref}`, dash('POST', '/api/projects', { name: spec.name, ref: spec.ref, environments: spec.extra }));
      list = (await must('projects', dash('GET', '/api/projects'))).projects;
    }
    let p = list.find((x) => x.ref === spec.ref);
    const missing = spec.extra.filter((k) => !p.environments.some((e) => e.kind === k));
    for (const kind of missing) {
      log(`adding ${kind} to ${spec.name} — up to a minute…`);
      await must(`add ${kind}`, dash('POST', `/api/projects/${spec.ref}/environments`, { kind }));
    }
    if (missing.length) p = (await must('projects', dash('GET', '/api/projects'))).projects.find((x) => x.ref === spec.ref);
    for (const e of p.environments) {
      if (e.status !== 'ready') {
        log(`${e.ref} is "${e.status}": open API & Settings → Projects and press Retry, then run this again`);
        continue;
      }
      await seedEnv(p, e, spec, e.kind === 'production');
      if (!(await check(spec, e, e.kind === 'production'))) process.exitCode = 1;
    }
  }
  console.log('\nDone. Pick "Demo Shop" or "Demo Notes" with the logo at the top left of the dashboard.');
  console.log(`Demo users: <name>@${DEMO_DOMAIN} (password in tests/demo.mjs).`);
}

try {
  await main();
} catch (e) {
  console.error(`\n✗ ${e.message}`);
  process.exitCode = 1;
} finally {
  // the temporary admin the script used (same as the tests')
  await db.query('DELETE FROM hse_dashboard.admins WHERE email LIKE $1', [`${PREFIX}-admin-%@${TEST_DOMAIN}`]).catch(() => {});
  await db.end();
}
