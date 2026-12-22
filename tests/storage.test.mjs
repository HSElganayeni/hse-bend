// Storage: upload/download/signed links, folder listing, upload slots, access rules.
import { admin, client, db, env, ok, PREFIX, section, sleep, uniq } from './lib.mjs';

export default async function () {
  section('Storage · files');
  const bucket = `${PREFIX}-${uniq()}`;
  const a = admin();
  let r = await a.storage.createBucket(bucket, { public: false });
  ok(!r.error, `private bucket created (${r.error?.message ?? bucket})`);
  const st = a.storage.from(bucket);
  r = await st.upload('a/one.txt', new Blob(['hello']), { contentType: 'text/plain', upsert: true });
  ok(!r.error, 'upload');
  r = await st.download('a/one.txt');
  ok(r.data && (await r.data.text()) === 'hello', 'download');
  r = await st.createSignedUrl('a/one.txt', 60);
  const signed = await fetch(r.data.signedUrl);
  ok(signed.ok && (await signed.text()) === 'hello', 'signed link');

  section('Storage · folder listing (paged in the database)');
  for (let i = 0; i < 12; i++) await st.upload(`a/f${String(i).padStart(2, '0')}.txt`, new Blob([`x${i}`]), { contentType: 'text/plain', upsert: true });
  await st.upload('a/sub/deep.txt', new Blob(['d']), { contentType: 'text/plain', upsert: true });
  await st.upload('a/zz/deep.txt', new Blob(['d']), { contentType: 'text/plain', upsert: true });
  const names = (x) => x.data?.map((i) => i.name).join(',');
  r = await st.list('a', { limit: 5 });
  ok(names(r) === 'sub,zz,f00.txt,f01.txt,f02.txt', `page 1, folders first (${names(r)})`);
  r = await st.list('a', { limit: 5, offset: 5 });
  ok(names(r) === 'f03.txt,f04.txt,f05.txt,f06.txt,f07.txt', 'page 2');
  r = await st.list('a', { limit: 100, search: 'f1' });
  ok(names(r) === 'f10.txt,f11.txt', 'search');
  r = await st.list('a', { limit: 3, sortBy: { column: 'name', order: 'desc' } });
  ok(names(r) === 'zz,sub,one.txt', 'sort');
  r = await st.list('a', { limit: 100, search: '%' });
  ok(r.data?.length === 0, '"%" is searched as text');

  section('Storage · access rules');
  r = await client().storage.from(bucket).list('a');
  ok(Array.isArray(r.data) ? r.data.length === 0 : !!r.error, 'signed out: private bucket looks empty');
  r = await client().storage.from(bucket).download('a/one.txt');
  ok(!!r.error, 'signed out: download refused');

  // a bucket whose rules only allow adding and reading (no rule for changing files)
  const drop = `${PREFIX}-drop-${uniq()}`;
  await a.storage.createBucket(drop, { public: true });
  await db.query(`CREATE POLICY "${drop} add" ON storage.objects FOR INSERT TO anon WITH CHECK (bucket_id = '${drop}')`);
  await db.query(`CREATE POLICY "${drop} read" ON storage.objects FOR SELECT TO anon USING (bucket_id = '${drop}')`);
  try {
    r = await client().storage.from(drop).upload('p.png', new Blob(['png'], { type: 'image/png' }));
    ok(!r.error, `add-only rules: upload works (${r.error?.message ?? 'ok'})`);
    const pic = await fetch(`${env.url}/storage/v1/object/public/${drop}/p.png`);
    ok(pic.headers.get('content-type') === 'image/png', `the file keeps its type (${pic.headers.get('content-type')})`);
    const { rows } = await db.query('SELECT metadata FROM storage.objects WHERE bucket_id = $1', [drop]);
    ok(rows[0]?.metadata?.mimetype === 'image/png' && rows[0].metadata.size === 3, 'its type and size are saved');
    r = await client().storage.from(drop).upload('p.png', new Blob(['other']), { contentType: 'text/html', upsert: true });
    ok(!!r.error, 'replacing a file is still refused without a rule for it');
    r = await client().storage.from(bucket).upload('x.png', new Blob(['png']), { contentType: 'image/png' });
    ok(!!r.error, 'adding to another bucket is still refused');
  } finally {
    await db.query(`DROP POLICY "${drop} add" ON storage.objects`);
    await db.query(`DROP POLICY "${drop} read" ON storage.objects`);
  }

  section('Storage · upload slots');
  const big = new Uint8Array(8 * 1024 * 1024);
  const up = (i) =>
    fetch(`${env.url}/storage/v1/object/${bucket}/big${i}.bin`, {
      method: 'POST',
      headers: { apikey: env.service, authorization: `Bearer ${env.service}`, 'content-type': 'application/octet-stream', 'x-upsert': 'true' },
      body: big,
    });
  const res = await Promise.all(Array.from({ length: 12 }, (_, i) => up(i)));
  const codes = res.map((x) => x.status);
  ok(codes.includes(200) && codes.every((c) => c === 200 || c === 503), `12 big uploads at once: some wait their turn (${codes.join(',')})`);
  const busy = res.find((x) => x.status === 503);
  ok(!busy || busy.headers.get('retry-after') === '2', 'busy answers tell the app to retry');
  await sleep(1000);
  ok((await up('after')).ok, 'slots are free again afterwards');
}
