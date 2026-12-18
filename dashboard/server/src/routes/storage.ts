// Dashboard → HSE Storage (uses the service key server-side; never sent to the browser).
import type { FastifyInstance, FastifyReply } from 'fastify';
import { Readable } from 'node:stream';
import { config } from '../config.js';
import { envHeader, pool, ident, literal } from '../db.js';
import { ApiError, bad, notFound } from '../errors.js';
import { logActivity } from '../admin-auth.js';

const headers = () => ({ apikey: config.serviceRoleKey, authorization: `Bearer ${config.serviceRoleKey}`, ...envHeader() });
const BUCKET_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const encPath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

async function call(path: string, init: { method?: string; body?: unknown; raw?: Buffer; contentType?: string } = {}) {
  const r = await fetch(`${config.storageUrl}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      ...headers(),
      ...(init.raw ? { 'content-type': init.contentType ?? 'application/octet-stream', 'x-upsert': 'true' } : {}),
      ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: init.raw ? new Uint8Array(init.raw) : init.body !== undefined ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(60_000),
  }).catch(() => {
    throw new ApiError(503, 'Storage service is not reachable');
  });
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new ApiError(r.status, String(data.message ?? 'Storage error'));
  return data;
}

const TEMPLATES = ['user_folder', 'authenticated_read', 'authenticated_write', 'public_read'] as const;
type Template = (typeof TEMPLATES)[number];

function templateSql(bucket: string, t: Template): string {
  const b = literal(bucket);
  const own = `bucket_id = ${b} AND (storage.foldername(name))[1] = (SELECT auth.uid())::text`;
  switch (t) {
    case 'user_folder':
      return `CREATE POLICY ${ident(`${bucket}: users manage their own folder`)} ON storage.objects FOR ALL TO authenticated USING (${own}) WITH CHECK (${own})`;
    case 'authenticated_read':
      return `CREATE POLICY ${ident(`${bucket}: signed-in users can read`)} ON storage.objects FOR SELECT TO authenticated USING (bucket_id = ${b})`;
    case 'authenticated_write':
      return `CREATE POLICY ${ident(`${bucket}: signed-in users can read and write`)} ON storage.objects FOR ALL TO authenticated USING (bucket_id = ${b}) WITH CHECK (bucket_id = ${b})`;
    case 'public_read':
      return `CREATE POLICY ${ident(`${bucket}: anyone can read`)} ON storage.objects FOR SELECT TO anon, authenticated USING (bucket_id = ${b})`;
  }
}

export async function storageRoutes(app: FastifyInstance): Promise<void> {
  // Raw uploads from the dashboard (up to the storage size limit)
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: 512 * 1024 * 1024 }, (_r, body, done) =>
    done(null, body),
  );

  app.get('/api/storage/buckets', async () => call('/bucket'));

  app.post('/api/storage/buckets', async (req) => {
    const b = (req.body ?? {}) as { name?: string; public?: boolean; fileSizeLimitMb?: number | null; mimeTypes?: string };
    const name = b.name ?? '';
    if (!BUCKET_RE.test(name)) throw bad('Bucket name: lowercase letters, numbers, . _ -');
    const mimes = (b.mimeTypes ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    await call('/bucket', {
      method: 'POST',
      body: {
        name,
        public: b.public === true,
        file_size_limit: b.fileSizeLimitMb ? Math.round(b.fileSizeLimitMb * 1024 * 1024) : null,
        allowed_mime_types: mimes.length ? mimes : null,
      },
    });
    await logActivity(req, 'bucket_created', name);
    return { ok: true };
  });

  app.put('/api/storage/buckets/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    const b = (req.body ?? {}) as { public?: boolean; fileSizeLimitMb?: number | null; mimeTypes?: string };
    const mimes = (b.mimeTypes ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    await call(`/bucket/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: {
        public: b.public === true,
        file_size_limit: b.fileSizeLimitMb ? Math.round(b.fileSizeLimitMb * 1024 * 1024) : null,
        allowed_mime_types: mimes.length ? mimes : null,
      },
    });
    await logActivity(req, 'bucket_updated', id);
    return { ok: true };
  });

  app.post('/api/storage/buckets/:id/empty', async (req) => {
    const id = (req.params as { id: string }).id;
    await call(`/bucket/${encodeURIComponent(id)}/empty`, { method: 'POST', body: {} });
    await logActivity(req, 'bucket_emptied', id);
    return { ok: true };
  });

  app.delete('/api/storage/buckets/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    await call(`/bucket/${encodeURIComponent(id)}`, { method: 'DELETE' });
    await logActivity(req, 'bucket_deleted', id);
    return { ok: true };
  });

  app.post('/api/storage/list', async (req) => {
    const b = (req.body ?? {}) as { bucket?: string; prefix?: string };
    if (!b.bucket) throw bad('Missing bucket');
    return { items: await call(`/object/list/${encodeURIComponent(b.bucket)}`, { method: 'POST', body: { prefix: b.prefix ?? '', limit: 1000 } }) };
  });

  app.post('/api/storage/upload', async (req) => {
    const q = (req.query ?? {}) as { bucket?: string; path?: string; type?: string };
    if (!q.bucket || !q.path) throw bad('Missing bucket or path');
    const type = q.type && /^[\w.+-]+\/[\w.+-]+$/.test(q.type) ? q.type : 'application/octet-stream';
    await call(`/object/${encodeURIComponent(q.bucket)}/${encPath(q.path)}`, {
      method: 'POST',
      raw: req.body as Buffer,
      contentType: type,
    });
    await logActivity(req, 'file_uploaded', `${q.bucket}/${q.path}`);
    return { ok: true };
  });

  app.post('/api/storage/delete', async (req) => {
    const b = (req.body ?? {}) as { bucket?: string; paths?: string[] };
    if (!b.bucket || !Array.isArray(b.paths) || !b.paths.length) throw bad('Nothing to delete');
    await call(`/object/${encodeURIComponent(b.bucket)}`, { method: 'DELETE', body: { prefixes: b.paths } });
    await logActivity(req, 'files_deleted', `${b.bucket}: ${b.paths.length} file(s)`);
    return { ok: true };
  });

  app.get('/api/storage/download', async (req, reply: FastifyReply) => {
    const q = (req.query ?? {}) as { bucket?: string; path?: string };
    if (!q.bucket || !q.path) throw bad('Missing bucket or path');
    const r = await fetch(`${config.storageUrl}/object/${encodeURIComponent(q.bucket)}/${encPath(q.path)}?download`, {
      headers: headers(),
    });
    if (!r.ok || !r.body) throw notFound('File not found');
    reply
      .header('Content-Type', r.headers.get('content-type') ?? 'application/octet-stream')
      .header('Content-Disposition', r.headers.get('content-disposition') ?? 'attachment')
      .header('Content-Security-Policy', "default-src 'none'; sandbox");
    return reply.send(Readable.fromWeb(r.body as never));
  });

  // ---- access rules for files (RLS policies on storage.objects)
  app.get('/api/storage/policies', async () => {
    const { rows } = await pool.query(
      `SELECT policyname AS name, cmd AS command, roles, qual AS using FROM pg_policies
       WHERE schemaname = 'storage' AND tablename = 'objects' ORDER BY policyname`,
    );
    return { policies: rows };
  });

  app.post('/api/storage/policies', async (req) => {
    const b = (req.body ?? {}) as { bucket?: string; template?: Template };
    if (!b.bucket || !BUCKET_RE.test(b.bucket)) throw bad('Choose a bucket');
    if (!b.template || !TEMPLATES.includes(b.template)) throw bad('Choose a rule');
    await pool.query(templateSql(b.bucket, b.template));
    await logActivity(req, 'storage_policy_added', `${b.bucket}:${b.template}`);
    return { ok: true };
  });

  app.delete('/api/storage/policies/:name', async (req) => {
    const name = (req.params as { name: string }).name;
    const { rows } = await pool.query(
      "SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = $1",
      [name],
    );
    if (!rows.length) throw notFound('Rule not found');
    await pool.query(`DROP POLICY ${ident(name)} ON storage.objects`);
    await logActivity(req, 'storage_policy_deleted', name);
    return { ok: true };
  });
}
