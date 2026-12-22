// HSE Storage — Supabase-compatible storage API on SeaweedFS (S3).
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { verifyToken } from './tokens.js';
import { config } from './config.js';
import { asCaller, pool, projects, type Client } from './db.js';
import { PROJECT_HEADER, type Env } from './projects.js';
import { E, StorageError } from './errors.js';
import { copyObject, deleteEnvFiles, deleteObjects, ensureBucket, getObject, keyOf, ping, putObject } from './s3.js';

// Each project environment signs with its own secret (docs/TECHNICAL.md).
// (remembered per secret: "New keys" in the dashboard changes an environment's secret)
const keys = new Map<string, { secret: string; k: Uint8Array }>();
const key = () => {
  const env = projects.current();
  let c = keys.get(env.id);
  if (!c || c.secret !== env.jwtSecret) keys.set(env.id, (c = { secret: env.jwtSecret, k: new TextEncoder().encode(env.jwtSecret) }));
  return c.k;
};
// Signed file links: HS256 with the environment's secret (made here, below).
const verify = async (t: string) => (await jwtVerify(t, key(), { algorithms: ['HS256'] })).payload;
// API keys and users' access tokens: HS256 or ES256 (Auth's published keys, tokens.ts).
const verifyCaller = (t: string) => verifyToken(t, projects.current());

const BUCKET_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const RESERVED = new Set(['public', 'sign', 'list', 'info', 'authenticated', 'move', 'copy', 'upload']);
const MIME_RE = /^[\w.+-]+\/[\w.+-]+$/;

interface Bucket {
  id: string;
  name: string;
  public: boolean;
  file_size_limit: string | null;
  allowed_mime_types: string[] | null;
  created_at: Date;
  updated_at: Date;
}

const app = Fastify({
  trustProxy: true,
  bodyLimit: config.maxFileSize + 1024 * 1024,
  logger: {
    level: 'info',
    serializers: { req: (req) => ({ method: req.method, url: (req.url ?? '').split('?')[0] }) },
  },
});

await app.register(multipart, { limits: { fileSize: config.maxFileSize, files: 1, fields: 10 } });

// JSON (tolerates empty bodies, drops prototype-pollution keys)
app.removeContentTypeParser('application/json');
app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => {
  const text = (body as Buffer).toString('utf8');
  const isUpload =
    (req.method === 'POST' || req.method === 'PUT') && /^\/object\/(?!list\/|sign\/|move$|copy$|move\?|copy\?)/.test(req.url);
  if (isUpload) return done(null, body); // a JSON *file* being uploaded
  if (!text.trim()) return done(null, {});
  try {
    done(null, JSON.parse(text, (k, v) => (k === '__proto__' || k === 'constructor' ? undefined : v)));
  } catch {
    done(E.invalid('Invalid JSON body'), undefined);
  }
});
// Any other content type = raw file upload
app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

// ---------------------------------------------------------------- upload slots
// Uploads are buffered in memory, so only MAX_CONCURRENT_UPLOADS run at the same time.
// Checked before the body is read; extra uploads get 503 + Retry-After (clients retry).
const UPLOAD_PATH = /^\/object\/(?!list\/|sign\/|move(?:$|\?)|copy(?:$|\?)|info\/|public\/|authenticated\/)[^/]+\/./;
let activeUploads = 0;
declare module 'fastify' {
  interface FastifyRequest {
    hseUploadSlot?: boolean;
    hseEnv?: Env;
  }
}
// Which project environment (docs/TECHNICAL.md): set by the gateway from /p/<ref>/…
app.addHook('onRequest', async (req, reply) => {
  const env = await projects.resolve(req.headers[PROJECT_HEADER]);
  if (!env) return reply.code(404).send({ statusCode: '404', error: 'not_found', message: 'Project not found' });
  req.hseEnv = env;
});
// The handler runs inside its environment (set here, after the body was read, so it is kept).
app.addHook('preHandler', (req, _reply, done) => (req.hseEnv ? projects.run(req.hseEnv, done) : done()));
const releaseSlot = async (req: FastifyRequest) => {
  if (req.hseUploadSlot) {
    req.hseUploadSlot = false;
    activeUploads--;
  }
};
app.addHook('onRequest', async (req, reply) => {
  if ((req.method !== 'POST' && req.method !== 'PUT') || !UPLOAD_PATH.test(req.url)) return;
  if (activeUploads >= config.maxConcurrentUploads) {
    return reply
      .code(503)
      .header('Retry-After', '2')
      .send({ statusCode: '503', error: 'Busy', message: 'Too many uploads at the same time, please retry' });
  }
  activeUploads++;
  req.hseUploadSlot = true;
});
app.addHook('onResponse', releaseSlot);
app.addHook('onRequestAbort', releaseSlot);

// ---------------------------------------------------------------- helpers
function bearer(req: FastifyRequest): string | null {
  const h = req.headers.authorization;
  return h && h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : null;
}

/** API key must be valid; the caller is the Bearer user if present, otherwise the API key's role. */
async function caller(req: FastifyRequest): Promise<JWTPayload> {
  const apikey = req.headers.apikey;
  if (typeof apikey !== 'string' || !apikey) throw E.noApiKey();
  let keyClaims: JWTPayload;
  try {
    keyClaims = await verifyCaller(apikey);
  } catch {
    throw E.badApiKey();
  }
  if (keyClaims.role !== 'anon' && keyClaims.role !== 'service_role') throw E.badApiKey();
  const token = bearer(req);
  if (!token || token === apikey) return keyClaims;
  try {
    const claims = await verifyCaller(token);
    if (!['anon', 'authenticated', 'service_role'].includes(String(claims.role))) throw new Error();
    return claims;
  } catch {
    throw E.badJwt();
  }
}

async function requireService(req: FastifyRequest): Promise<void> {
  if ((await caller(req)).role !== 'service_role') throw E.forbidden('Only the service key can manage buckets');
}

function cleanName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw : '';
  if (
    !name ||
    name.length > 1024 ||
    name.startsWith('/') ||
    name.endsWith('/') ||
    name.includes('//') ||
    name.split('/').some((s) => s === '.' || s === '..') ||
    /[\x00-\x1f\x7f\\]/.test(name)
  ) {
    throw E.invalid('Invalid key');
  }
  return name;
}

async function getBucket(id: string): Promise<Bucket> {
  const { rows } = await pool.query<Bucket>('SELECT * FROM storage.buckets WHERE id = $1', [id]);
  if (!rows[0]) throw E.bucketNotFound();
  return rows[0];
}

function params(req: FastifyRequest): { bucket: string; name: string } {
  const p = req.params as { bucket: string; '*': string };
  return { bucket: p.bucket, name: cleanName(p['*']) };
}

/** Streams an object to the client with safe headers (user files can never run scripts here). */
async function sendObject(req: FastifyRequest, reply: FastifyReply, bucket: string, name: string, meta: Record<string, unknown>) {
  const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
  let obj;
  try {
    obj = await getObject(keyOf(bucket, name), range);
  } catch {
    throw E.notFound();
  }
  const filename = name.split('/').pop() ?? 'file';
  const download = (req.query as Record<string, string | undefined>).download;
  reply
    .header('Content-Type', String(meta.mimetype ?? obj.contentType ?? 'application/octet-stream'))
    .header('Cache-Control', String(meta.cacheControl ?? 'max-age=3600'))
    .header('X-Content-Type-Options', 'nosniff')
    .header('Content-Security-Policy', "default-src 'none'; sandbox")
    .header('Accept-Ranges', 'bytes');
  if (obj.eTag) reply.header('ETag', obj.eTag);
  if (obj.lastModified) reply.header('Last-Modified', obj.lastModified.toUTCString());
  if (obj.contentLength !== undefined) reply.header('Content-Length', obj.contentLength);
  if (download !== undefined) {
    const as = download || filename;
    reply.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(as)}`);
  }
  if (range && obj.contentRange) reply.code(206).header('Content-Range', obj.contentRange);
  return reply.send(obj.body);
}

/** Reads the uploaded file from a multipart form or a raw body. */
async function readUpload(req: FastifyRequest): Promise<{ data: Buffer; mimetype: string; cacheControl: string }> {
  let data: Buffer;
  let mimetype: string;
  let cacheControl = typeof req.headers['cache-control'] === 'string' ? req.headers['cache-control'] : '3600';
  if (req.isMultipart()) {
    const file = await req.file();
    if (!file) throw E.invalid('No file in upload');
    data = await file.toBuffer().catch(() => {
      throw E.tooLarge();
    });
    mimetype = file.mimetype;
    const cc = file.fields.cacheControl as { value?: unknown } | undefined;
    if (cc && typeof cc.value === 'string') cacheControl = cc.value;
  } else {
    data = Buffer.isBuffer(req.body) ? req.body : Buffer.from(typeof req.body === 'string' ? req.body : '');
    mimetype = String(req.headers['content-type'] ?? 'application/octet-stream').split(';')[0]!.trim();
  }
  if (!MIME_RE.test(mimetype)) mimetype = 'application/octet-stream';
  if (/^\d+$/.test(cacheControl)) cacheControl = `max-age=${cacheControl}`;
  if (!/^[\w=, -]{1,100}$/.test(cacheControl)) cacheControl = 'max-age=3600';
  return { data, mimetype, cacheControl };
}

function checkLimits(b: Bucket, size: number, mimetype: string): void {
  const limit = b.file_size_limit ? Number(b.file_size_limit) : config.maxFileSize;
  if (size > Math.min(limit, config.maxFileSize)) throw E.tooLarge();
  if (b.allowed_mime_types?.length) {
    const ok = b.allowed_mime_types.some((m) =>
      m.endsWith('/*') ? mimetype.startsWith(m.slice(0, -1)) : m.toLowerCase() === mimetype.toLowerCase(),
    );
    if (!ok) throw E.badMime(mimetype);
  }
}

// ---------------------------------------------------------------- health
app.get('/health', { logLevel: 'warn' }, async () => ({ status: (await ping()) ? 'ok' : 'degraded', name: 'hse-storage' }));

// ---------------------------------------------------------------- buckets (service key only)
function bucketBody(req: FastifyRequest) {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const mimes = b.allowed_mime_types;
  if (mimes !== undefined && mimes !== null && (!Array.isArray(mimes) || mimes.some((m) => typeof m !== 'string' || !/^[\w.+-]+\/[\w.+*-]+$/.test(m)))) {
    throw E.invalid('allowed_mime_types must be a list like ["image/png", "image/*"]');
  }
  const limit = b.file_size_limit;
  if (limit !== undefined && limit !== null && (typeof limit !== 'number' || limit <= 0)) {
    throw E.invalid('file_size_limit must be a positive number of bytes');
  }
  return {
    public: b.public === true,
    limit: (limit as number | null | undefined) ?? null,
    mimes: (mimes as string[] | null | undefined) ?? null,
    raw: b,
  };
}

app.get('/bucket', async (req) => {
  await requireService(req);
  return (await pool.query<Bucket>('SELECT * FROM storage.buckets ORDER BY created_at')).rows;
});

app.get('/bucket/:id', async (req) => {
  await requireService(req);
  return getBucket((req.params as { id: string }).id);
});

app.post('/bucket', async (req) => {
  await requireService(req);
  const { public: isPublic, limit, mimes, raw } = bucketBody(req);
  const id = String(raw.id ?? raw.name ?? '');
  if (!BUCKET_RE.test(id) || RESERVED.has(id)) {
    throw E.invalid('Bucket name: lowercase letters, numbers, . _ - (and not a reserved word)');
  }
  const { rowCount } = await pool.query(
    `INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
     VALUES ($1, $1, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [id, isPublic, limit, mimes],
  );
  if (!rowCount) throw E.exists('Bucket already exists');
  return { name: id };
});

app.put('/bucket/:id', async (req) => {
  await requireService(req);
  const id = (req.params as { id: string }).id;
  const { public: isPublic, limit, mimes } = bucketBody(req);
  const { rowCount } = await pool.query(
    `UPDATE storage.buckets SET public = $2, file_size_limit = $3, allowed_mime_types = $4, updated_at = now() WHERE id = $1`,
    [id, isPublic, limit, mimes],
  );
  if (!rowCount) throw E.bucketNotFound();
  return { message: 'Successfully updated' };
});

app.post('/bucket/:id/empty', async (req) => {
  await requireService(req);
  const id = (req.params as { id: string }).id;
  await getBucket(id);
  const { rows } = await pool.query<{ name: string }>('DELETE FROM storage.objects WHERE bucket_id = $1 RETURNING name', [id]);
  await deleteObjects(rows.map((r) => keyOf(id, r.name)));
  return { message: 'Successfully emptied' };
});

app.delete('/bucket/:id', async (req) => {
  await requireService(req);
  const id = (req.params as { id: string }).id;
  await getBucket(id);
  const { rows } = await pool.query('SELECT 1 FROM storage.objects WHERE bucket_id = $1 LIMIT 1', [id]);
  if (rows.length) throw E.exists('Bucket is not empty — empty it first');
  await pool.query('DELETE FROM storage.buckets WHERE id = $1', [id]);
  return { message: 'Successfully deleted' };
});

// ---------------------------------------------------------------- upload
async function upload(req: FastifyRequest, upsert: boolean) {
  const claims = await caller(req);
  const { bucket, name } = params(req);
  const b = await getBucket(bucket);
  const { data, mimetype, cacheControl } = await readUpload(req);
  checkLimits(b, data.length, mimetype);
  const owner = claims.role === 'authenticated' && typeof claims.sub === 'string' ? claims.sub : null;

  const row = await asCaller(claims, async (c: Client) => {
    // Metadata first (RLS decides), file second, commit last → never a file without permission.
    let r;
    if (upsert) {
      const existing = await c.query('SELECT id FROM storage.objects WHERE bucket_id = $1 AND name = $2', [bucket, name]);
      r = existing.rows.length
        ? await c.query(
            `UPDATE storage.objects SET owner = COALESCE($3, owner), updated_at = now() WHERE bucket_id = $1 AND name = $2 RETURNING id`,
            [bucket, name, owner],
          )
        : await c.query(`INSERT INTO storage.objects (bucket_id, name, owner) VALUES ($1, $2, $3) RETURNING id`, [bucket, name, owner]);
      if (!r.rows.length) throw E.rls();
    } else {
      r = await c.query(`INSERT INTO storage.objects (bucket_id, name, owner) VALUES ($1, $2, $3) RETURNING id`, [bucket, name, owner]);
    }
    const { eTag } = await putObject(keyOf(bucket, name), data, mimetype, cacheControl);
    const metadata = {
      eTag,
      size: data.length,
      mimetype,
      cacheControl,
      lastModified: new Date().toISOString(),
      contentLength: data.length,
      httpStatusCode: 200,
    };
    // The caller was allowed to add the file; its type and size are written by the server itself, as a
    // bucket often has no rule for changing files (the update would then silently do nothing).
    const { id } = r.rows[0] as { id: string };
    await c.query("SELECT set_config('role', 'none', true)");
    await c.query('UPDATE storage.objects SET metadata = $2 WHERE id = $1', [id, JSON.stringify(metadata)]);
    return { id };
  });
  return { Id: row.id, Key: `${bucket}/${name}` };
}

app.post('/object/:bucket/*', async (req) => upload(req, req.headers['x-upsert'] === 'true'));
app.put('/object/:bucket/*', async (req) => upload(req, true));

// ---------------------------------------------------------------- download
async function authedDownload(req: FastifyRequest, reply: FastifyReply) {
  const claims = await caller(req);
  const { bucket, name } = params(req);
  await getBucket(bucket);
  const meta = await asCaller(claims, async (c) => {
    const { rows } = await c.query<{ metadata: Record<string, unknown> }>(
      'SELECT metadata FROM storage.objects WHERE bucket_id = $1 AND name = $2',
      [bucket, name],
    );
    if (!rows[0]) throw E.notFound();
    return rows[0].metadata;
  });
  return sendObject(req, reply, bucket, name, meta);
}

app.get('/object/:bucket/*', authedDownload);
app.get('/object/authenticated/:bucket/*', authedDownload);

// Public buckets: no key needed (like Supabase public URLs)
app.get('/object/public/:bucket/*', async (req, reply) => {
  const { bucket, name } = params(req);
  const b = await getBucket(bucket);
  if (!b.public) throw E.notFound();
  const { rows } = await pool.query<{ metadata: Record<string, unknown> }>(
    'SELECT metadata FROM storage.objects WHERE bucket_id = $1 AND name = $2',
    [bucket, name],
  );
  if (!rows[0]) throw E.notFound();
  return sendObject(req, reply, bucket, name, rows[0].metadata);
});

app.get('/object/info/:bucket/*', async (req) => {
  const claims = await caller(req);
  const { bucket, name } = params(req);
  return asCaller(claims, async (c) => {
    const { rows } = await c.query(
      'SELECT id, name, bucket_id, owner, metadata, created_at, updated_at, last_accessed_at FROM storage.objects WHERE bucket_id = $1 AND name = $2',
      [bucket, name],
    );
    if (!rows[0]) throw E.notFound();
    return rows[0];
  });
});

// ---------------------------------------------------------------- signed URLs
app.post('/object/sign/:bucket/*', async (req) => {
  const claims = await caller(req);
  const { bucket, name } = params(req);
  const expiresIn = Number((req.body as { expiresIn?: number })?.expiresIn ?? 60);
  if (!Number.isFinite(expiresIn) || expiresIn < 1 || expiresIn > 60 * 60 * 24 * 365) {
    throw E.invalid('expiresIn must be between 1 second and 1 year');
  }
  await asCaller(claims, async (c) => {
    const { rows } = await c.query('SELECT 1 FROM storage.objects WHERE bucket_id = $1 AND name = $2', [bucket, name]);
    if (!rows.length) throw E.notFound();
  });
  const token = await new SignJWT({ url: `${bucket}/${name}` })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + Math.floor(expiresIn))
    .sign(key());
  const path = name.split('/').map(encodeURIComponent).join('/');
  return { signedURL: `/object/sign/${encodeURIComponent(bucket)}/${path}?token=${token}` };
});

app.get('/object/sign/:bucket/*', async (req, reply) => {
  const { bucket, name } = params(req);
  const token = (req.query as { token?: string }).token;
  if (!token) throw E.invalid('Missing token');
  let claims: JWTPayload;
  try {
    claims = await verify(token);
  } catch {
    throw E.invalid('Invalid or expired signature');
  }
  if (claims.url !== `${bucket}/${name}`) throw E.invalid('Invalid signature');
  const { rows } = await pool.query<{ metadata: Record<string, unknown> }>(
    'SELECT metadata FROM storage.objects WHERE bucket_id = $1 AND name = $2',
    [bucket, name],
  );
  if (!rows[0]) throw E.notFound();
  return sendObject(req, reply, bucket, name, rows[0].metadata);
});

// ---------------------------------------------------------------- list
app.post('/object/list/:bucket', async (req) => {
  const claims = await caller(req);
  const bucket = (req.params as { bucket: string }).bucket;
  await getBucket(bucket);
  const b = (req.body ?? {}) as {
    prefix?: string;
    limit?: number;
    offset?: number;
    search?: string;
    sortBy?: { column?: string; order?: string };
  };
  let prefix = typeof b.prefix === 'string' ? b.prefix.replace(/^\/+/, '') : '';
  if (prefix && !prefix.endsWith('/')) prefix += '/';
  if (prefix.length > 1024 || prefix.includes('..')) throw E.invalid('Invalid prefix');
  const limit = Math.min(1000, Math.max(1, Number(b.limit ?? 100) || 100));
  const offset = Math.min(1_000_000, Math.max(0, Math.floor(Number(b.offset ?? 0)) || 0));
  const search = typeof b.search === 'string' ? b.search.toLowerCase().slice(0, 200) : '';
  const like = prefix.replace(/[\\%_]/g, (m) => `\\${m}`) + '%';
  const searchLike = '%' + search.replace(/[\\%_]/g, (m) => `\\${m}`) + '%';
  const start = prefix.length + 1;
  const col = ['name', 'created_at', 'updated_at'].includes(String(b.sortBy?.column)) ? String(b.sortBy!.column) : 'name';
  const dir = b.sortBy?.order === 'desc' ? 'DESC' : 'ASC';

  // Folders first, then files; sorting, search and paging happen in the database.
  return asCaller(claims, async (c) => {
    const { rows } = await c.query(
      `SELECT name, id, created_at, updated_at, last_accessed_at, metadata FROM (
         SELECT split_part(substr(name, $3), '/', 1) AS name, NULL::uuid AS id, NULL::timestamptz AS created_at,
                NULL::timestamptz AS updated_at, NULL::timestamptz AS last_accessed_at, NULL::jsonb AS metadata, 0 AS kind
         FROM storage.objects
         WHERE bucket_id = $1 AND name LIKE $2 ESCAPE '\\' AND position('/' in substr(name, $3)) > 0
         GROUP BY 1
         UNION ALL
         SELECT substr(name, $3), id, created_at, updated_at, last_accessed_at, metadata, 1
         FROM storage.objects
         WHERE bucket_id = $1 AND name LIKE $2 ESCAPE '\\' AND position('/' in substr(name, $3)) = 0
       ) x
       WHERE lower(name) LIKE $4 ESCAPE '\\'
       ORDER BY kind, ${col} ${dir} NULLS LAST, name
       LIMIT $5 OFFSET $6`,
      [bucket, like, start, searchLike, limit, offset],
    );
    return rows;
  });
});

// ---------------------------------------------------------------- delete
app.delete('/object/:bucket', async (req) => {
  const claims = await caller(req);
  const bucket = (req.params as { bucket: string }).bucket;
  await getBucket(bucket);
  const prefixes = (req.body as { prefixes?: unknown })?.prefixes;
  if (!Array.isArray(prefixes) || !prefixes.length || prefixes.length > 1000) {
    throw E.invalid('prefixes must be a list of 1–1000 file paths');
  }
  const names = prefixes.map(cleanName);
  const deleted = await asCaller(claims, async (c) => {
    const { rows } = await c.query(
      'DELETE FROM storage.objects WHERE bucket_id = $1 AND name = ANY($2) RETURNING name, id, bucket_id, metadata, created_at, updated_at',
      [bucket, names],
    );
    return rows;
  });
  await deleteObjects(deleted.map((r) => keyOf(bucket, r.name)));
  return deleted;
});

app.delete('/object/:bucket/*', async (req) => {
  const claims = await caller(req);
  const { bucket, name } = params(req);
  const deleted = await asCaller(claims, async (c) => {
    const { rows } = await c.query('DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2 RETURNING name', [bucket, name]);
    return rows;
  });
  if (!deleted.length) throw E.notFound();
  await deleteObjects([keyOf(bucket, name)]);
  return { message: 'Successfully deleted' };
});

// ---------------------------------------------------------------- move / copy
function moveBody(req: FastifyRequest) {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const bucket = String(b.bucketId ?? '');
  return { bucket, from: cleanName(b.sourceKey), to: cleanName(b.destinationKey) };
}

app.post('/object/move', async (req) => {
  const claims = await caller(req);
  const { bucket, from, to } = moveBody(req);
  await getBucket(bucket);
  await asCaller(claims, async (c) => {
    const { rows } = await c.query(
      'UPDATE storage.objects SET name = $3, updated_at = now() WHERE bucket_id = $1 AND name = $2 RETURNING id',
      [bucket, from, to],
    );
    if (!rows.length) throw E.notFound();
    await copyObject(keyOf(bucket, from), keyOf(bucket, to));
  });
  await deleteObjects([keyOf(bucket, from)]);
  return { message: 'Successfully moved' };
});

app.post('/object/copy', async (req) => {
  const claims = await caller(req);
  const { bucket, from, to } = moveBody(req);
  await getBucket(bucket);
  const owner = claims.role === 'authenticated' && typeof claims.sub === 'string' ? claims.sub : null;
  await asCaller(claims, async (c) => {
    const { rows } = await c.query<{ metadata: unknown }>('SELECT metadata FROM storage.objects WHERE bucket_id = $1 AND name = $2', [
      bucket,
      from,
    ]);
    if (!rows[0]) throw E.notFound();
    await c.query('INSERT INTO storage.objects (bucket_id, name, owner, metadata) VALUES ($1, $2, $3, $4)', [
      bucket,
      to,
      owner,
      JSON.stringify(rows[0].metadata),
    ]);
    await copyObject(keyOf(bucket, from), keyOf(bucket, to));
  });
  return { Key: `${bucket}/${to}` };
});

// ---------------------------------------------------------------- errors
app.setErrorHandler((err, req, reply) => {
  const send = (status: number, error: string, message: string) =>
    reply.code(status).send({ statusCode: String(status), error, message });
  if (err instanceof StorageError) return send(err.status, err.error, err.message);
  const pg = err as { code?: string; message?: string };
  if (pg.code === 'PT401') return send(401, 'Unauthorized', 'Session expired or revoked');
  if (pg.code === '42501') return send(403, 'Unauthorized', 'new row violates row-level security policy');
  if (pg.code === '23505') return send(409, 'Duplicate', 'The resource already exists');
  if (pg.code === '23503') return send(404, 'Bucket not found', 'Bucket not found');
  const code = (err as { code?: string }).code;
  if (code === 'FST_REQ_FILE_TOO_LARGE' || code === 'FST_ERR_CTP_BODY_TOO_LARGE') return send(413, 'Payload too large', 'The object exceeded the maximum allowed size');
  const status = (err as { statusCode?: number }).statusCode;
  if (status && status < 500) return send(status, 'Bad Request', 'Bad request');
  req.log.error(err);
  return send(500, 'Internal', 'Internal server error');
});

app.setNotFoundHandler((_req, reply) => reply.code(404).send({ statusCode: '404', error: 'not_found', message: 'Not found' }));

async function main() {
  // Own tables in every project environment (the first project must be ready).
  for (const env of await projects.all()) {
    if (env.isDefault) await projects.prepare(env);
    else await projects.prepare(env).catch(() => {});
  }
  for (let i = 0; ; i++) {
    try {
      await ensureBucket();
      break;
    } catch (e) {
      if (i >= 30) throw e;
      app.log.warn('waiting for SeaweedFS…');
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  await app.listen({ host: '0.0.0.0', port: config.port });
  void sweepDeleted();
  setInterval(() => void sweepDeleted(), 60_000).unref();
}

// Files of deleted project environments (docs/TECHNICAL.md): the dashboard drops the database and
// lists the environment in hse_platform.deleted_environments; its files are removed here.
let sweeping = false;
async function sweepDeleted() {
  if (sweeping) return;
  sweeping = true;
  try {
    const { rows } = await projects.defaultPool.query<{ id: string }>(
      'SELECT id FROM hse_platform.deleted_environments WHERE files_removed_at IS NULL',
    );
    for (const r of rows) {
      const n = await deleteEnvFiles(r.id);
      await projects.defaultPool.query('UPDATE hse_platform.deleted_environments SET files_removed_at = now() WHERE id = $1', [r.id]);
      app.log.info(`removed ${n} files of deleted environment ${r.id}`);
    }
  } catch (e) {
    if ((e as { code?: string }).code !== '42P01') app.log.warn(`removing files of deleted environments: ${(e as Error).message}`);
  } finally {
    sweeping = false;
  }
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    await app.close().catch(() => {});
    await projects.end().catch(() => {});
    process.exit(0);
  });
}

main().catch((err) => {
  console.error('HSE Storage failed to start:', err);
  process.exit(1);
});
