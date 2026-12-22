// Project export / import (docs/TECHNICAL.md, "Export and import"): one environment → one file
// the admin downloads, protected by a password they choose; the file → a new project, on this
// server or another one.
//
// The file: "HSEXPORT1" | salt (16) | iv (12) | password check (16) | AES-256-GCM( gzip( entries ) ) | tag (16)
// key = scrypt(password, salt). Entries: [u32 header length][JSON {name, size}][bytes] …, then u32 0.
//   manifest.json   what it is (source project, when, counts)
//   db.dump         the environment's whole database (pg_dump -Fc): tables, users, functions, settings…
//   secrets.json    the secrets that are encrypted with keys of this server (function secrets,
//                   sign-in provider secrets, messaging provider secrets), in clear text: they are
//                   encrypted again with the new project's keys on import. The file itself is encrypted.
//   file:<n>        file contents; their bucket / path / type are in manifest.json
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import pg from 'pg';
import { BACKUP_DIR, dbArgs, run } from './changes.js';
import { config } from './config.js';
import { envApiKey, envDataSecret, type EnvKeyInput } from './envkeys.js';
import { bad } from './errors.js';
import { switchFileLinks, type LinkSwitch } from './file-links.js';

export const EXPORT_DIR = join(BACKUP_DIR, '_exports');
const WORK_DIR = join(BACKUP_DIR, '_work');
const MAGIC = Buffer.from('HSEXPORT1');
const HEAD = MAGIC.length + 16 + 12 + 16;
export const EXPORT_FILE_RE = /^[a-z0-9-]{1,40}-[0-9]{8}-[0-9]{6}\.hse$/;
/** the auth service's secret settings (auth/src/settings.ts SECRET_FIELDS) */
const AUTH_SECRET_FIELDS: Record<string, string[]> = { smtp: ['pass'], google: ['client_secret'], apple: ['private_key'], captcha: ['secret'] };
const MESSAGING_SECRET_COLS = ['apns_p8_enc', 'fcm_sa_enc', 'wa_token_enc', 'wa_app_secret_enc'];

export interface Manifest {
  format: 1;
  exportedAt: string;
  source: { ref: string; project: string; name: string; kind: string };
  files: { entry: string; bucket: string; path: string; type: string | null }[];
}
interface Secrets {
  functions: { name: string; key: string; value: string }[];
  auth: { section: string; field: string; value: string }[];
  messaging: Record<string, string>;
  /** users' authenticator-app (TOTP) secrets, by factor id (missing in older export files) */
  mfa?: { id: string; secret: string }[];
}

// ---------------------------------------------------------------- keys of an environment
const sha = (s: string) => createHash('sha256').update(s).digest();
export const keysOf = (env: EnvKeyInput) => {
  const data = envDataSecret(config.jwtSecret, env);
  return { functions: sha(`hse-functions-secrets:${data}`), auth: sha(`hse-settings:${data}`) };
};
// functions + messaging: base64(iv | tag | data); auth: v1:iv:tag:data
export function sealBlob(key: Buffer, text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
function openBlob(key: Buffer, blob: string): string {
  const raw = Buffer.from(blob, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}
export function sealAuth(key: Buffer, text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return `v1:${iv.toString('base64')}:${c.getAuthTag().toString('base64')}:${data.toString('base64')}`;
}
function openAuth(key: Buffer, value: string): string {
  const [v, iv, tag, data] = value.split(':');
  if (v !== 'v1' || !iv || !tag || !data) throw new Error('unknown secret format');
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
}

function dbClient(dbName: string): pg.Client {
  const u = new URL(config.databaseUrl);
  u.pathname = `/${encodeURIComponent(dbName)}`;
  return new pg.Client({ connectionString: u.toString(), application_name: 'hse-dashboard-setup', statement_timeout: 120_000 });
}
async function withClient<T>(dbName: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = dbClient(dbName);
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => {});
  }
}

// ---------------------------------------------------------------- the file format
const passwordKey = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password, salt, 32, { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? reject(e) : resolve(k))),
  );
const checkOf = (key: Buffer) => createHmac('sha256', key).update('hse-export-check').digest().subarray(0, 16);

export function checkPassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < 10) throw bad('Password: at least 10 characters');
  if (password.length > 200) throw bad('Password: at most 200 characters');
  return password;
}

/** Writes the entries (files in `dir`, in this order) as one encrypted file. */
async function pack(dir: string, names: string[], out: string, password: string): Promise<void> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await passwordKey(password, salt);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  async function* entries() {
    for (const name of names) {
      const { size } = await stat(join(dir, name));
      const h = Buffer.from(JSON.stringify({ name, size }));
      const len = Buffer.alloc(4);
      len.writeUInt32BE(h.length);
      yield Buffer.concat([len, h]);
      for await (const chunk of createReadStream(join(dir, name))) yield chunk as Buffer;
    }
    yield Buffer.alloc(4); // end
  }
  const file = createWriteStream(out, { mode: 0o600 });
  file.write(Buffer.concat([MAGIC, salt, iv, checkOf(key)]));
  await pipeline(
    Readable.from(entries()),
    createGzip({ level: 6 }),
    cipher,
    async function* (enc: AsyncIterable<Buffer>) {
      for await (const c of enc) yield c;
      yield cipher.getAuthTag(); // the tag closes the file
    },
    file,
  );
}

/** Reads an export file into `dir` (entries saved as numbered files). Wrong password or a changed file: refused. */
async function unpack(file: string, dir: string, password: string): Promise<Map<string, string>> {
  const { size } = await stat(file);
  if (size < HEAD + 16) throw bad("This isn't an export file");
  const fh = await open(file, 'r');
  const head = Buffer.alloc(HEAD);
  const tag = Buffer.alloc(16);
  try {
    await fh.read(head, 0, HEAD, 0);
    await fh.read(tag, 0, 16, size - 16);
  } finally {
    await fh.close();
  }
  if (!head.subarray(0, MAGIC.length).equals(MAGIC)) throw bad("This isn't an export file (or it was made by a newer version)");
  const salt = head.subarray(MAGIC.length, MAGIC.length + 16);
  const iv = head.subarray(MAGIC.length + 16, MAGIC.length + 28);
  const key = await passwordKey(password, salt);
  if (!timingSafeEqual(checkOf(key), head.subarray(MAGIC.length + 28, HEAD))) throw bad('Wrong password');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);

  const names = new Map<string, string>(); // entry name → saved file
  let buf: Buffer = Buffer.alloc(0);
  let current: { left: number; fh: Awaited<ReturnType<typeof open>> } | null = null;
  let done = false;
  let n = 0;
  const take = async (chunk: Buffer): Promise<void> => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (!done) {
      if (current) {
        if (!buf.length) return;
        const part = buf.subarray(0, Math.min(current.left, buf.length));
        buf = buf.subarray(part.length);
        await current.fh.write(part);
        current.left -= part.length;
        if (current.left === 0) {
          await current.fh.close();
          current = null;
        }
        continue;
      }
      if (buf.length < 4) return;
      const hl = buf.readUInt32BE(0);
      if (hl === 0) {
        done = true;
        return;
      }
      if (hl > 4096) throw new Error('damaged file');
      if (buf.length < 4 + hl) return;
      const h = JSON.parse(buf.subarray(4, 4 + hl).toString('utf8')) as { name?: unknown; size?: unknown };
      buf = buf.subarray(4 + hl);
      if (typeof h.name !== 'string' || !/^(manifest\.json|db\.dump|secrets\.json|file:[0-9]{1,9})$/.test(h.name) || names.has(h.name))
        throw new Error('damaged file');
      if (typeof h.size !== 'number' || !Number.isSafeInteger(h.size) || h.size < 0) throw new Error('damaged file');
      const saved = join(dir, `e${n++}`);
      names.set(h.name, saved);
      const fh = await open(saved, 'w', 0o600);
      if (h.size === 0) await fh.close();
      else current = { left: h.size, fh };
    }
  };
  const parser = new Writable({
    write(chunk: Buffer, _enc, cb) {
      take(chunk).then(() => cb(), cb);
    },
  });
  try {
    await pipeline(createReadStream(file, { start: HEAD, end: size - 17 }), decipher, createGunzip(), parser);
  } catch (e) {
    throw bad(`The file is damaged or was changed (${(e as Error).message})`);
  }
  if (!done || !names.has('manifest.json') || !names.has('db.dump')) throw bad('The file is incomplete');
  return names;
}

// ---------------------------------------------------------------- export
export interface ExportSource extends EnvKeyInput {
  dbName: string;
  projectRef: string;
  kind: string;
  name: string;
}

/** Makes the export file of an environment; returns its file name (in EXPORT_DIR). */
export async function exportEnvironment(src: ExportSource, password: string): Promise<{ file: string; size: number; files: number }> {
  await sweep();
  const work = join(WORK_DIR, randomBytes(8).toString('hex'));
  await mkdir(work, { recursive: true, mode: 0o700 });
  await mkdir(EXPORT_DIR, { recursive: true, mode: 0o700 });
  try {
    const { env, args } = dbArgs(src.dbName);
    await run('pg_dump', [...args, '-Fc', '-Z', '0', '-f', join(work, 'db.dump')], env);

    // secrets encrypted with this server's keys, in clear (the export file is encrypted)
    const keys = keysOf(src);
    const secrets: Secrets = { functions: [], auth: [], messaging: {}, mfa: [] };
    const objects = await withClient(src.dbName, async (c) => {
      const fs = await c.query<{ name: string; key: string; value_enc: string }>('SELECT name, key, value_enc FROM hse_dashboard.function_secrets').catch(() => ({ rows: [] }));
      for (const r of fs.rows) secrets.functions.push({ name: r.name, key: r.key, value: openBlob(keys.functions, r.value_enc) });
      const st = await c.query<{ key: string; value: Record<string, unknown> }>('SELECT key, value FROM auth.settings').catch(() => ({ rows: [] }));
      for (const r of st.rows)
        for (const f of AUTH_SECRET_FIELDS[r.key] ?? []) {
          const v = r.value?.[f];
          if (typeof v === 'string' && v) secrets.auth.push({ section: r.key, field: f, value: openAuth(keys.auth, v) });
        }
      const mf = await c
        .query<{ id: string; secret_enc: string }>('SELECT id, secret_enc FROM auth.mfa_factors WHERE secret_enc IS NOT NULL')
        .catch(() => ({ rows: [] }));
      for (const r of mf.rows) secrets.mfa!.push({ id: r.id, secret: openAuth(keys.auth, r.secret_enc) });
      const ms = await c.query(`SELECT ${MESSAGING_SECRET_COLS.join(', ')} FROM messaging.settings LIMIT 1`).catch(() => ({ rows: [] as Record<string, unknown>[] }));
      for (const col of MESSAGING_SECRET_COLS) {
        const v = ms.rows[0]?.[col];
        if (typeof v === 'string' && v) {
          try {
            secrets.messaging[col] = openBlob(config.messagingSecretsKey, v);
          } catch {
            secrets.messaging[col] = openBlob(config.legacyMessagingSecretsKey, v);
          }
        }
      }
      return (
        await c.query<{ bucket: string; path: string; type: string | null }>(
          `SELECT bucket_id AS bucket, name AS path, metadata->>'mimetype' AS type FROM storage.objects ORDER BY bucket_id, name`,
        )
      ).rows;
    });
    await writeFile(join(work, 'secrets.json'), JSON.stringify(secrets), { mode: 0o600 });

    // file contents, through the storage service (it knows where they are kept)
    const key = envApiKey(config.jwtSecret, src, 'service_role');
    const headers = { apikey: key, authorization: `Bearer ${key}`, ...(src.isDefault ? {} : { 'x-hse-project': src.ref }) };
    const files: Manifest['files'] = [];
    for (const [i, o] of objects.entries()) {
      const r = await fetch(`${config.storageUrl}/object/${encodeURIComponent(o.bucket)}/${o.path.split('/').map(encodeURIComponent).join('/')}`, { headers });
      if (!r.ok || !r.body) throw new Error(`file ${o.bucket}/${o.path}: storage answered ${r.status}`);
      const entry = `file:${i}`;
      await pipeline(Readable.fromWeb(r.body as import('node:stream/web').ReadableStream), createWriteStream(join(work, `f${i}`), { mode: 0o600 }));
      files.push({ entry, bucket: o.bucket, path: o.path, type: o.type });
    }
    const manifest: Manifest = {
      format: 1,
      exportedAt: new Date().toISOString(),
      source: { ref: src.ref, project: src.projectRef, name: src.name, kind: src.kind },
      files,
    };
    await writeFile(join(work, 'manifest.json'), JSON.stringify(manifest), { mode: 0o600 });
    // entry names in the file ← names in the work folder
    const order = ['manifest.json', 'secrets.json', 'db.dump', ...files.map((_, i) => `f${i}`)];
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const out = `${src.ref}-${stamp}.hse`;
    await packNamed(work, order, join(EXPORT_DIR, out), password);
    return { file: out, size: (await stat(join(EXPORT_DIR, out))).size, files: files.length };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
// work-folder names f<i> are written as entries file:<i>
async function packNamed(dir: string, order: string[], out: string, password: string): Promise<void> {
  const named = join(dir, '_named');
  await mkdir(named, { mode: 0o700 });
  const { link } = await import('node:fs/promises');
  const names: string[] = [];
  for (const n of order) {
    const entry = /^f[0-9]+$/.test(n) ? `file:${n.slice(1)}` : n;
    await link(join(dir, n), join(named, entry));
    names.push(entry);
  }
  await pack(named, names, out, password);
}

/** Exports older than a day are removed (and work folders left by a crash). */
export async function sweep(): Promise<void> {
  const old = Date.now() - 24 * 3600 * 1000;
  for (const d of [EXPORT_DIR, WORK_DIR]) {
    const list = await readdir(d).catch(() => [] as string[]);
    for (const f of list) {
      const st = await stat(join(d, f)).catch(() => null);
      if (st && st.mtimeMs < old) await rm(join(d, f), { recursive: true, force: true });
    }
  }
}

// ---------------------------------------------------------------- import
export interface Unpacked {
  dir: string;
  manifest: Manifest;
  secrets: Secrets;
  dump: string;
  fileOf: (entry: string) => string | undefined;
}

/** Saves an uploaded export to a work folder and opens it (checks the password first). */
export async function openUpload(body: NodeJS.ReadableStream, password: string, maxBytes: number): Promise<Unpacked> {
  await sweep();
  const dir = join(WORK_DIR, randomBytes(8).toString('hex'));
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    const upload = join(dir, 'upload.hse');
    let seen = 0;
    await pipeline(
      body as NodeJS.ReadableStream & AsyncIterable<Buffer>,
      async function* (src: AsyncIterable<Buffer>) {
        for await (const chunk of src) {
          seen += chunk.length;
          if (seen > maxBytes) throw bad('The file is too big');
          yield chunk;
        }
      },
      createWriteStream(upload, { mode: 0o600 }),
    );
    const parts = join(dir, 'parts');
    await mkdir(parts, { mode: 0o700 });
    const names = await unpack(upload, parts, password);
    await rm(upload, { force: true });
    const manifest = JSON.parse(await readFile(names.get('manifest.json')!, 'utf8')) as Manifest;
    if (manifest.format !== 1 || !Array.isArray(manifest.files)) throw bad('Unknown export format');
    const secrets = names.has('secrets.json')
      ? (JSON.parse(await readFile(names.get('secrets.json')!, 'utf8')) as Secrets)
      : { functions: [], auth: [], messaging: {} };
    return { dir, manifest, secrets, dump: names.get('db.dump')!, fileOf: (e) => names.get(e) };
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}

/** The new environment's database: the exported one, with its secrets encrypted for it. */
export async function restoreDatabase(dbName: string, target: EnvKeyInput, u: Unpacked): Promise<void> {
  const { env, args } = dbArgs(dbName);
  try {
    await run('pg_restore', [...args, '--exit-on-error', '--single-transaction', u.dump], env);
  } catch (e) {
    throw new Error(`restoring the database failed: ${(e as Error).message.slice(0, 500)}`);
  }
  const keys = keysOf(target);
  await withClient(dbName, async (c) => {
    await c.query('BEGIN');
    await c.query(`SET LOCAL hse.capture = 'off'`);
    await c.query('DELETE FROM hse_dashboard.function_secrets').catch(() => {});
    for (const s of u.secrets.functions)
      await c.query('INSERT INTO hse_dashboard.function_secrets (name, key, value_enc) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [
        s.name,
        s.key,
        sealBlob(keys.functions, s.value),
      ]);
    for (const s of u.secrets.auth)
      await c.query(`UPDATE auth.settings SET value = jsonb_set(value, $2, to_jsonb($3::text)) WHERE key = $1`, [s.section, `{${s.field}}`, sealAuth(keys.auth, s.value)]);
    for (const f of u.secrets.mfa ?? [])
      await c.query('UPDATE auth.mfa_factors SET secret_enc = $2 WHERE id = $1', [f.id, sealAuth(keys.auth, f.secret)]);
    for (const [col, v] of Object.entries(u.secrets.messaging))
      if (MESSAGING_SECRET_COLS.includes(col)) await c.query(`UPDATE messaging.settings SET ${col} = $1`, [sealBlob(config.messagingSecretsKey, v)]);
    await c.query('COMMIT');
  });
}

/** Puts the files back, through the storage service of the new environment. */
export async function restoreFiles(target: EnvKeyInput, u: Unpacked): Promise<number> {
  const key = envApiKey(config.jwtSecret, target, 'service_role');
  let n = 0;
  for (const f of u.manifest.files) {
    const path = u.fileOf(f.entry);
    if (!path || typeof f.bucket !== 'string' || typeof f.path !== 'string') continue;
    const body = await readFile(path);
    const r = await fetch(`${config.storageUrl}/object/${encodeURIComponent(f.bucket)}/${f.path.split('/').map(encodeURIComponent).join('/')}`, {
      method: 'POST',
      headers: {
        apikey: key,
        authorization: `Bearer ${key}`,
        'x-hse-project': target.ref,
        'x-upsert': 'true',
        'content-type': f.type || 'application/octet-stream',
      },
      body,
    });
    if (!r.ok) throw new Error(`file ${f.bucket}/${f.path}: storage answered ${r.status} ${(await r.text()).slice(0, 200)}`);
    n++;
  }
  return n;
}

/** Links to the project's own public files, saved in its rows, now point at the copies here.
 *  Matched by the old project's address name on any server: its address may have changed since a link was saved. */
export async function restoreFileLinks(dbName: string, target: EnvKeyInput, u: Unpacked): Promise<LinkSwitch> {
  const old = u.manifest.source?.ref;
  if (typeof old !== 'string' || !/^[a-z0-9-]{1,40}$/.test(old)) return { columns: [], changed: [], failed: [] };
  return withClient(dbName, async (c) => {
    // the app's own schemas: not the platform's, not an extension's
    const { rows } = await c.query<{ n: string }>(
      `SELECT nspname AS n FROM pg_namespace n
        WHERE nspname !~ '^(pg_|hse_)' AND nspname <> ALL ('{information_schema,auth,storage,realtime,messaging,extensions}')
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e')`,
    );
    return switchFileLinks(c, rows.map((r) => r.n), `https?://[^/[:space:]"'<>()]+/p/${old}`, target.ref);
  });
}
