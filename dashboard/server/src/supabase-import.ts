// Copies a Supabase project into a new, empty HSE project: tables and data, views, functions, access
// rules, users (same ids and passwords) and files. The source is only ever read.
// Its database address and service key are kept in memory while the job runs: never saved or logged.
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import pg from 'pg';
import { policySql } from './changes.js';
import { config } from './config.js';
import { envApiKey, type EnvKeyInput } from './envkeys.js';
import { bad } from './errors.js';
import { checkHeaders, checkUrl, preview } from './routes/automations.js';
import { SUPABASE_CA } from './supabase-ca.js';
import { copyFunctions, copySettings, inspectCloud, projectRefOf, SUPABASE_API, type Cloud } from './supabase-cloud.js';
import { FN_NAME_RE } from './functions-store.js';
import { keysOf, sealAuth } from './transfer.js';
import { randomBytes } from 'node:crypto';

// Supabase's own schemas and the stack's: everything else is the app's and is copied.
const SKIP_SCHEMAS = [
  'auth', 'storage', 'realtime', 'extensions', 'messaging', 'graphql', 'graphql_public', 'vault', 'information_schema',
  'pgbouncer', 'pgsodium', 'pgsodium_masks', 'supabase_functions', 'supabase_migrations', 'net', 'cron',
  '_realtime', '_analytics', '_supavisor', 'supavisor',
];
// Extensions that only make sense inside Supabase's own platform.
const SKIP_EXTENSIONS = ['plpgsql', 'pg_graphql', 'supabase_vault', 'pgsodium', 'pg_net', 'pg_cron', 'supautils'];
const MAX_WARNINGS = 200;

export interface SourceInput {
  dbUrl: string;
  projectUrl?: string;
  serviceKey?: string;
  accessToken?: string;
}
interface Source {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  /** 'verified': a Supabase address, its certificate is checked; true: encrypted only */
  ssl: 'verified' | boolean;
  files: { base: string; key: string } | null;
  cloud: Cloud | null;
}

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const table = (s: string, t: string) => `${ident(s)}.${ident(t)}`;
const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

export function parseSource(input: SourceInput): Source {
  const raw = String(input.dbUrl ?? '').trim();
  // parsed by hand: a password with # ? / or @ in it is common, and breaks ordinary URL parsing
  const m = /^postgres(?:ql)?:\/\/([^:@/]+):(.*)@(\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+)(?::(\d{1,5}))?\/([A-Za-z0-9_-]+)(?:\?(.*))?$/.exec(raw);
  if (!m) throw bad('Database address: it looks like postgresql://user:password@host:5432/postgres');
  const [, user, password, host, port, database, query] = m;
  if (password!.includes('[YOUR-PASSWORD]')) throw bad('Put your database password where the address says [YOUR-PASSWORD]');
  if (!/^[A-Za-z0-9._-]+$/.test(decode(user!))) throw bad('Database address: unexpected user name');
  if (port === '6543') throw bad('Use the "Session pooler" address (port 5432), not the "Transaction pooler" (6543)');

  let files: Source['files'] = null;
  const url = String(input.projectUrl ?? '').trim();
  const key = String(input.serviceKey ?? '').trim();
  if (url || key) {
    if (!url || !key) throw bad('For the files, give both the project URL and the service key');
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      throw bad('Project URL: it looks like https://abcd.supabase.co');
    }
    // plain http only for a server on the same machine or network (no dots in its name)
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && !u.hostname.includes('.'))) throw bad('Project URL must start with https://');
    if (!/^[A-Za-z0-9._-]+$/.test(key)) throw bad('That does not look like a service key');
    files = { base: u.origin, key };
  }
  let cloud: Cloud | null = null;
  const token = String(input.accessToken ?? '').trim();
  if (token) {
    if (!/^[A-Za-z0-9_.-]{20,300}$/.test(token)) throw bad('That does not look like a Supabase access token (it starts with sbp_)');
    const internal = !!files && files.base.startsWith('http://'); // only allowed for a name without dots
    const ref = internal ? 'internal' : projectRefOf(files?.base, decode(user!));
    if (!ref) throw bad('Could not tell the project id: use the project URL (https://abcd.supabase.co) so the Edge Functions and settings can be read');
    cloud = { token, ref, api: internal ? `${files!.base}/v1` : SUPABASE_API };
  }
  return {
    host: host!.replace(/^\[|\]$/g, ''),
    port: Number(port ?? 5432),
    user: decode(user!),
    password: decode(password!),
    database: database!,
    ssl: /\.supabase\.(com|co|red)$/i.test(host!) ? 'verified' : !new URLSearchParams(query).getAll('sslmode').includes('disable'),
    files,
    cloud,
  };
}

/** Error text without the password or key in it. */
export function clean(e: unknown, src: Source | null): string {
  let s = String((e as Error)?.message ?? e);
  for (const secret of [src?.password, src?.files?.key, src?.cloud?.token]) if (secret && secret.length > 3) s = s.split(secret).join('•••');
  return s.slice(0, 1500);
}

async function connect(src: Source): Promise<pg.Client> {
  const c = new pg.Client({
    host: src.host,
    port: src.port,
    user: src.user,
    password: src.password,
    database: src.database,
    // like libpq's sslmode=verify-ca (as Supabase's own tool does) and =require
    ssl: src.ssl === 'verified' ? { ca: SUPABASE_CA, checkServerIdentity: () => undefined } : src.ssl ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 20_000,
    application_name: 'hse-supabase-import',
  });
  c.on('error', () => {});
  try {
    await c.connect();
    await c.query('SET default_transaction_read_only = on');
    await c.query(`SET search_path = ''`); // so every name read back is fully qualified
  } catch (e) {
    await c.end().catch(() => {});
    const msg = clean(e, src);
    throw bad(`Could not connect to the source database: ${msg}${/ENETUNREACH|ENOTFOUND|EAI_AGAIN/.test(msg) ? ' (use the "Session pooler" address from Supabase → Connect)' : ''}`);
  }
  return c;
}

/** The same after a long wait: a lost moment of network must not end an import that ran for hours. */
async function reconnect(src: Source): Promise<pg.Client> {
  for (let i = 1; ; i++) {
    try {
      return await connect(src);
    } catch (e) {
      if (i === 5) throw e;
      await new Promise((r) => setTimeout(r, i * 3000));
    }
  }
}

async function appSchemas(c: pg.Client): Promise<string[]> {
  const { rows } = await c.query<{ nspname: string }>(
    `SELECT n.nspname FROM pg_catalog.pg_namespace n
      WHERE n.nspname NOT LIKE 'pg\\_%' AND n.nspname NOT LIKE 'hse\\_%' AND n.nspname <> ALL ($1)
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_namespace'::regclass
                         AND d.objid = n.oid AND d.deptype = 'e')
      ORDER BY 1`,
    [SKIP_SCHEMAS],
  );
  return rows.map((r) => r.nspname);
}

async function appTables(c: pg.Client, schemas: string[]) {
  const { rows } = await c.query<{ s: string; t: string; rows: number }>(
    `SELECT n.nspname AS s, c.relname AS t, greatest(c.reltuples, 0)::float8 AS rows
       FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p') AND NOT c.relispartition
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
      ORDER BY 1, 2`,
    [schemas],
  );
  return rows;
}

const exists = async (c: pg.Client, rel: string) => !!(await c.query('SELECT pg_catalog.to_regclass($1) AS r', [rel])).rows[0].r;

export interface Inspection {
  schemas: string[];
  tables: number;
  rows: number;
  users: number;
  usersWithoutEmail: number;
  buckets: number;
  files: number;
  fileBytes: number;
  functions: number;
  jobs: number;
  webhooks: number;
  warnings: string[];
}

/** What is in the source, before anything is created. */
export async function inspect(src: Source, targetExtensions: Set<string>): Promise<Inspection> {
  const c = await connect(src);
  try {
    const warnings: string[] = [];
    const schemas = await appSchemas(c);
    const tables = await appTables(c, schemas);
    let users = 0;
    let usersWithoutEmail = 0;
    if (await exists(c, 'auth.users')) {
      const r = await c.query(`SELECT count(*)::int AS n, count(*) FILTER (WHERE coalesce(j->>'email', '') = '')::int AS bare
                                 FROM (SELECT pg_catalog.to_jsonb(u) AS j FROM auth.users u) x WHERE j->>'deleted_at' IS NULL`);
      users = r.rows[0].n;
      usersWithoutEmail = r.rows[0].bare;
    } else warnings.push('No sign-in users table (auth.users): is this a Supabase database?');
    if (usersWithoutEmail) warnings.push(`Users without an email (phone or anonymous sign-in) that can't be imported: ${usersWithoutEmail}.`);

    let buckets = 0;
    let files = 0;
    let fileBytes = 0;
    if (await exists(c, 'storage.objects')) {
      buckets = (await c.query('SELECT count(*)::int AS n FROM storage.buckets')).rows[0].n;
      const r = await c.query(`SELECT count(*)::int AS n, coalesce(sum((metadata->>'size')::bigint), 0)::float8 AS b FROM storage.objects`);
      files = r.rows[0].n;
      fileBytes = r.rows[0].b;
    }
    if (files && !src.files) warnings.push(`${files} files will NOT be copied: add the project URL and service key to copy them.`);
    if (src.files) {
      const r = await fetch(`${src.files.base}/storage/v1/bucket`, {
        headers: { apikey: src.files.key, authorization: `Bearer ${src.files.key}` },
        redirect: 'manual',
        signal: AbortSignal.timeout(20_000),
      }).catch((e: Error) => bad(`Could not reach the project URL: ${clean(e, src)}`));
      if (r instanceof Error) throw r;
      if (!r.ok) throw bad(`The project URL or service key was refused (${r.status})`);
    }

    let functions = 0;
    if (src.cloud) {
      try {
        const k = await inspectCloud(src.cloud);
        functions = k.functions;
        warnings.push(...k.warnings);
      } catch (e) {
        throw bad(clean(e, src));
      }
    }
    const jobs = (await exists(c, 'cron.job')) ? (await c.query('SELECT count(*)::int AS n FROM cron.job')).rows[0].n : 0;
    const webhooks = (await webhookTriggers(c)).filter((t) => !t.problem).length;
    if (src.ssl === true) warnings.push("This is not a Supabase address, so who answers there can't be checked: import only over a network you trust.");
    if (!src.cloud) warnings.push('Edge Functions and sign-in settings will NOT be copied: add an access token to copy them.');

    const ext = await c.query<{ extname: string }>('SELECT extname FROM pg_catalog.pg_extension');
    const missing = ext.rows.map((r) => r.extname).filter((x) => x !== 'plpgsql' && (SKIP_EXTENSIONS.includes(x) || !targetExtensions.has(x)));
    if (missing.length) warnings.push(`Not available here: ${missing.join(', ')}. Anything that uses them will not work.`);
    return { schemas, tables: tables.length, rows: Math.round(tables.reduce((n, t) => n + t.rows, 0)), users, usersWithoutEmail, buckets, files, fileBytes, functions, jobs, webhooks, warnings };
  } finally {
    await c.end().catch(() => {});
  }
}

// ---------------------------------------------------------------- the structure and the data
function targetEnv(): NodeJS.ProcessEnv {
  return { ...process.env, PGPASSWORD: decodeURIComponent(new URL(config.databaseUrl).password), PGAPPNAME: 'hse-dashboard-setup', PGOPTIONS: '-c hse.capture=off' };
}
function targetArgs(dbName: string): string[] {
  const u = new URL(config.databaseUrl);
  return ['-h', u.hostname, '-p', u.port || '5432', '-U', decodeURIComponent(u.username), '-d', dbName];
}

/** Lines of the dump that must be left out or changed (latin1: every byte stays as it was). */
function rewrite(line: string, roles: Set<string>): string | null {
  if (line.startsWith('ALTER DEFAULT PRIVILEGES ')) return null; // the stack sets its own
  const acl = /^(?:GRANT|REVOKE) .+ (?:TO|FROM) ("(?:[^"]|"")+"|[\w$]+|PUBLIC)(?: WITH GRANT OPTION)?;$/.exec(line);
  if (acl && acl[1] !== 'PUBLIC') {
    const role = Buffer.from(acl[1]!.replace(/^"|"$/g, '').replace(/""/g, '"'), 'latin1').toString('utf8');
    if (!roles.has(role)) return null;
  }
  return line.replace(/^CREATE SCHEMA (?!IF NOT EXISTS)/, 'CREATE SCHEMA IF NOT EXISTS ');
}

const ended = (p: ChildProcess) =>
  new Promise<number>((resolve, reject) => {
    p.on('error', reject);
    p.on('close', (code) => resolve(code ?? 1));
  });

/** pg_dump of one part of the source, straight into the new database. Returns the errors psql met. */
async function pipeSection(
  src: Source,
  dbName: string,
  section: 'pre-data' | 'data' | 'post-data',
  schemas: string[],
  snapshot: string | null,
  roles: Set<string>,
): Promise<string[]> {
  const ca = join(tmpdir(), 'hse-supabase-ca.pem');
  if (src.ssl === 'verified') await writeFile(ca, SUPABASE_CA);
  const dump = spawn(
    'pg_dump',
    [
      '-h', src.host, '-p', String(src.port), '-U', src.user, '-d', src.database, '-w',
      `--section=${section}`, '--no-owner', '--no-publications', '--no-subscriptions',
      ...(snapshot ? [`--snapshot=${snapshot}`] : []),
      ...schemas.flatMap((s) => ['-n', ident(s)]),
    ],
    {
      env: { PATH: process.env.PATH, PGPASSWORD: src.password, PGSSLMODE: src.ssl === 'verified' ? 'verify-ca' : src.ssl ? 'require' : 'disable', PGSSLROOTCERT: src.ssl === 'verified' ? ca : '', PGCONNECT_TIMEOUT: '20', PGAPPNAME: 'hse-supabase-import' },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  // Data loads all or nothing: a failed COPY must never let psql read rows as commands.
  const strict = section === 'data';
  const psql = spawn('psql', [...targetArgs(dbName), '-X', '-q', ...(strict ? ['-v', 'ON_ERROR_STOP=1', '-1'] : []), '-f', '-'], {
    env: targetEnv(),
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  let dumpErr = '';
  const errors: string[] = [];
  let tail = '';
  dump.stderr!.on('data', (d: Buffer) => (dumpErr = (dumpErr + d.toString()).slice(0, 2000)));
  psql.stderr!.on('data', (d: Buffer) => {
    const lines = (tail + d.toString()).split('\n');
    tail = lines.pop() ?? '';
    // Supabase's own webhook function is not here: those triggers are converted separately
    for (const l of lines) if (l.includes('ERROR:') && !/supabase_functions/.test(l) && errors.length < MAX_WARNINGS) errors.push(l.replace(/^psql:<stdin>:\d+: /, ''));
  });
  const done = Promise.all([ended(dump), ended(psql)]);
  done.catch(() => {});
  psql.stdin!.on('error', () => {}); // psql stopped: its exit code says why

  const send = async (s: string) => {
    if (psql.stdin!.destroyed || psql.exitCode !== null) throw new Error('stopped');
    if (!psql.stdin!.write(s, 'latin1')) await Promise.race([once(psql.stdin!, 'drain'), once(psql, 'close')]);
  };
  try {
    let rest = '';
    for await (const chunk of dump.stdout!) {
      const lines = (rest + (chunk as Buffer).toString('latin1')).split('\n');
      rest = lines.pop()!;
      let out = '';
      for (const line of lines) {
        const l = strict ? line : rewrite(line, roles); // rows are passed through untouched
        if (l !== null) out += `${l}\n`;
      }
      if (out) await send(out);
    }
    if (rest) await send(rest);
  } catch (e) {
    if ((e as Error).message !== 'stopped') throw e;
    dump.kill();
  } finally {
    psql.stdin!.end();
  }
  const [dumpCode, psqlCode] = await done;
  if (psqlCode !== 0) throw new Error(`loading the ${section} failed: ${errors[0] ?? `psql ${psqlCode}`}`);
  if (dumpCode !== 0) throw new Error(`reading the source failed: ${clean(dumpErr, src)}`);
  return errors;
}

// ---------------------------------------------------------------- users
async function copyUsers(from: pg.Client, to: pg.Client, key: Buffer, warn: (s: string) => void): Promise<number> {
  if (!(await exists(from, 'auth.users'))) return 0;
  let last = '00000000-0000-0000-0000-000000000000';
  let n = 0;
  let duplicates = 0;
  let skipped = 0;
  for (;;) {
    const { rows } = await from.query<{ id: string; j: Record<string, any> }>(
      'SELECT u.id, pg_catalog.to_jsonb(u) AS j FROM auth.users u WHERE u.id > $1 ORDER BY u.id LIMIT 500',
      [last],
    );
    if (!rows.length) break;
    last = rows[rows.length - 1]!.id;
    for (const { j: u } of rows) {
      if (u.deleted_at) continue;
      if (!u.email) {
        skipped++;
        continue;
      }
      const r = await to.query(
        `INSERT INTO auth.users (id, aud, role, email, encrypted_password, email_confirmed_at, last_sign_in_at,
                                 raw_app_meta_data, raw_user_meta_data, banned_until, created_at, updated_at)
         VALUES ($1, 'authenticated', 'authenticated', lower($2), $3, $4, $5, $6, $7, $8, coalesce($9::timestamptz, now()), coalesce($10::timestamptz, now()))
         ON CONFLICT DO NOTHING`,
        [
          u.id, u.email, u.encrypted_password || null, u.email_confirmed_at ?? u.confirmed_at ?? null, u.last_sign_in_at ?? null,
          JSON.stringify(u.raw_app_meta_data ?? { provider: 'email', providers: ['email'] }), JSON.stringify(u.raw_user_meta_data ?? {}),
          u.banned_until ?? null, u.created_at ?? null, u.updated_at ?? null,
        ],
      );
      if (r.rowCount) n++;
      else duplicates++;
    }
  }
  if (skipped) warn(`Users without an email that were not imported: ${skipped}.`);
  if (duplicates) warn(`Users not imported because another user has the same email: ${duplicates}.`);

  if (await exists(from, 'auth.identities')) {
    // Google, Apple and other sign-ins (email accounts need no identity here)
    const { rows } = await from.query<{ j: Record<string, any> }>(
      `SELECT pg_catalog.to_jsonb(i) AS j FROM auth.identities i WHERE i.provider NOT IN ('email', 'phone')`,
    );
    for (const { j: i } of rows) {
      const providerId = i.provider_id ?? i.identity_data?.sub ?? i.id;
      await to.query(
        `INSERT INTO auth.identities (user_id, provider, provider_id, identity_data, email, created_at, updated_at, last_sign_in_at)
         SELECT $1, $2, $3, $4, $5, coalesce($6::timestamptz, now()), coalesce($7::timestamptz, now()), $8
          WHERE EXISTS (SELECT 1 FROM auth.users WHERE id = $1) ON CONFLICT DO NOTHING`,
        [i.user_id, i.provider, String(providerId), JSON.stringify(i.identity_data ?? {}), i.email ?? i.identity_data?.email ?? null, i.created_at ?? null, i.updated_at ?? null, i.last_sign_in_at ?? null],
      );
    }
    if (rows.length) warn('Users sign in with Google / Apple / others: set those providers up again in Authentication → Settings.');
  }

  if (await exists(from, 'auth.mfa_factors')) {
    const { rows } = await from.query<{ j: Record<string, any> }>(
      `SELECT pg_catalog.to_jsonb(f) AS j FROM auth.mfa_factors f WHERE f.status::text = 'verified'`,
    );
    let lost = 0;
    for (const { j: f } of rows) {
      if (f.factor_type !== 'totp' || !/^[A-Z2-7]{16,}=*$/i.test(String(f.secret ?? ''))) {
        lost++;
        continue;
      }
      await to.query(
        `INSERT INTO auth.mfa_factors (id, user_id, factor_type, status, friendly_name, secret_enc)
         SELECT $1, $2, 'totp', 'verified', $3, $4 WHERE EXISTS (SELECT 1 FROM auth.users WHERE id = $2) ON CONFLICT DO NOTHING`,
        [f.id, f.user_id, f.friendly_name ?? null, sealAuth(key, f.secret)],
      );
    }
    if (lost) warn(`${lost} two-step sign-in methods could not be copied: those users set them up again.`);
  }
  return n;
}

// ---------------------------------------------------------------- files
// The copy can take hours: the source is asked over short connections, none is held open meanwhile.
async function copyFiles(src: Source, to: pg.Client, target: EnvKeyInput, warn: (s: string) => void, step: (s: string) => void) {
  const ask = async <T>(fn: (from: pg.Client) => Promise<T>): Promise<T> => {
    const from = await reconnect(src);
    try {
      return await fn(from);
    } finally {
      await from.end().catch(() => {});
    }
  };
  const start = await ask(async (from) => {
    if (!(await exists(from, 'storage.objects'))) return null;
    return {
      buckets: (await from.query<{ j: Record<string, any> }>('SELECT pg_catalog.to_jsonb(b) AS j FROM storage.buckets b')).rows.map((r) => r.j),
      total: (await from.query('SELECT count(*)::int AS n FROM storage.objects')).rows[0].n as number,
    };
  });
  if (!start) return { buckets: 0, files: 0 };
  const { buckets, total } = start;
  for (const b of buckets) {
    await to.query(
      `INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [b.id, b.name, !!b.public, b.file_size_limit ?? null, b.allowed_mime_types ?? null],
    );
  }
  if (!src.files) return { buckets: buckets.length, files: 0 };

  const key = envApiKey(config.jwtSecret, target, 'service_role');
  let last = ['', ''];
  let seen = 0;
  let files = 0;
  let failed = 0;
  for (;;) {
    const { rows } = await ask((from) =>
      from.query<{ bucket_id: string; name: string; j: Record<string, any> }>(
        `SELECT o.bucket_id, o.name, pg_catalog.to_jsonb(o) AS j FROM storage.objects o
          WHERE (o.bucket_id, o.name) > ($1, $2) ORDER BY o.bucket_id, o.name LIMIT 500`,
        last,
      ),
    );
    if (!rows.length) break;
    last = [rows[rows.length - 1]!.bucket_id, rows[rows.length - 1]!.name];
    for (const f of rows) {
      step(`copying files (${++seen} of ${total})`);
      const parts = f.name.split('/');
      const path = `${encodeURIComponent(f.bucket_id)}/${parts.map(encodeURIComponent).join('/')}`;
      try {
        if ([f.bucket_id, ...parts].some((p) => p === '.' || p === '..')) throw new Error('unusual name');
        const got = await fetch(`${src.files.base}/storage/v1/object/${path}`, {
          headers: { apikey: src.files.key, authorization: `Bearer ${src.files.key}`, 'accept-encoding': 'identity' },
          redirect: 'manual',
          signal: AbortSignal.timeout(30 * 60_000),
        });
        if (!got.ok) {
          await got.body?.cancel();
          throw new Error(`source answered ${got.status}`);
        }
        const length = got.headers.get('content-encoding') ? null : got.headers.get('content-length');
        const put = await fetch(`${config.storageUrl}/object/${path}`, {
          method: 'POST',
          headers: {
            apikey: key,
            authorization: `Bearer ${key}`,
            'x-hse-project': target.ref,
            'x-upsert': 'true',
            'content-type': got.headers.get('content-type') || f.j.metadata?.mimetype || 'application/octet-stream',
            ...(length ? { 'content-length': length } : {}),
          },
          body: got.body ?? Readable.toWeb(Readable.from([])),
          duplex: 'half',
          signal: AbortSignal.timeout(30 * 60_000),
        } as RequestInit);
        if (!put.ok) throw new Error(`storage answered ${put.status} ${(await put.text()).slice(0, 150)}`);
        await put.body?.cancel();
        const owner = f.j.owner ?? f.j.owner_id;
        if (typeof owner === 'string' && /^[0-9a-f-]{36}$/i.test(owner))
          await to.query('UPDATE storage.objects SET owner = $3 WHERE bucket_id = $1 AND name = $2', [f.bucket_id, f.name, owner]);
        files++;
      } catch (e) {
        if (++failed <= 20) warn(`File ${f.bucket_id}/${f.name}: ${clean(e, src)}`);
      }
    }
  }
  if (failed) warn(`${failed} files could not be copied.`);
  return { buckets: buckets.length, files };
}

// ---------------------------------------------------------------- webhooks and scheduled jobs
interface HookTrigger { name: string; schema: string; table: string; events: string[]; args: string[]; on: boolean; problem: string | null }

/** Supabase's "database webhooks": triggers that call supabase_functions.http_request(url, method, headers, params, timeout). */
async function webhookTriggers(c: pg.Client): Promise<HookTrigger[]> {
  const { rows } = await c.query<{ name: string; schema: string; rel: string; type: number; args: string; on: boolean }>(
    `SELECT t.tgname AS name, n.nspname AS schema, c.relname AS rel, t.tgtype::int AS type, t.tgenabled <> 'D' AS on, encode(t.tgargs, 'hex') AS args
       FROM pg_catalog.pg_trigger t
       JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
      WHERE NOT t.tgisinternal AND pn.nspname = 'supabase_functions' AND p.proname = 'http_request'`,
  );
  return rows.map((r) => ({
    name: r.name,
    schema: r.schema,
    table: r.rel,
    events: [r.type & 4 ? 'INSERT' : '', r.type & 16 ? 'UPDATE' : '', r.type & 8 ? 'DELETE' : ''].filter(Boolean),
    args: Buffer.from(r.args, 'hex').toString('utf8').split('\0').slice(0, 5),
    on: r.on,
    problem: r.schema !== 'public' ? 'webhooks work only on tables in the public schema' : r.type & 1 && !(r.type & 2) && !(r.type & 64) ? null : 'webhooks here run after each changed row, this one runs before the change or once per statement',
  }));
}

const FN_URL = /^https?:\/\/[^/]+\/functions\/v1\/([A-Za-z0-9_-]+)/;
const jsonObj = (v: string | undefined): Record<string, string> => {
  try {
    const o = JSON.parse(v || '{}');
    return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
};
// keys that belong to Supabase are not passed on: the function's own setting decides who may call it
const cleanHeaders = (h: Record<string, string>) =>
  Object.fromEntries(Object.entries(h).filter(([k]) => !/^(authorization|apikey|content-type|host|content-length|connection|transfer-encoding|x-hse-.*)$/i.test(k)));
const safeName = (s: string) => s.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^[^a-z0-9]+/, '').slice(0, 60) || 'imported';
/** Names that fit here; two that come out the same (or have no Latin letters) get a number, and the report says so. */
function namer(what: string, warn: (s: string) => void) {
  const used = new Set<string>();
  return (raw: string) => {
    const base = safeName(raw);
    let name = base;
    for (let i = 2; used.has(name); i++) name = `${base.slice(0, 55)}_${i}`;
    used.add(name);
    if (name !== base || base === 'imported') warn(`${what} "${raw}" is named "${name}" here.`);
    return name;
  };
}

async function copyAutomations(from: pg.Client, to: pg.Client, functions: Set<string>, warn: (s: string) => void) {
  let webhooks = 0;
  let jobs = 0;
  const hookName = namer('Webhook', warn);
  const jobName = namer('Job', warn);
  for (const t of await webhookTriggers(from)) {
    const [url = '', method = 'POST', headers, , timeout] = t.args;
    try {
      if (t.problem) throw new Error(t.problem);
      const fn = FN_URL.exec(url)?.[1]?.toLowerCase();
      const target = fn && FN_NAME_RE.test(fn) ? 'function' : 'url';
      if (target === 'url') checkUrl(url);
      const here = fn && functions.has(fn);
      const given = jsonObj(headers);
      await to.query('BEGIN');
      const { rows } = await to.query<{ id: string }>(
        `INSERT INTO hse_scheduler.webhooks (name, table_name, events, target, function_name, url, method, headers, timeout_s, secret, enabled)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [
          hookName(t.name), t.table, t.events, target, target === 'function' ? fn : null, target === 'url' ? url : null,
          ['POST', 'PUT', 'PATCH'].includes(method.toUpperCase()) ? method.toUpperCase() : 'POST',
          JSON.stringify(checkHeaders(cleanHeaders(given))), Math.min(30, Math.max(1, Math.ceil((Number(timeout) || 5000) / 1000))),
          randomBytes(32).toString('hex'), t.on && (target === 'url' || !!here),
        ],
      );
      await to.query(
        `CREATE TRIGGER ${ident(`hse_wh_${rows[0]!.id.replace(/-/g, '')}`)} AFTER ${t.events.join(' OR ')} ON ${table('public', t.table)}
           FOR EACH ROW EXECUTE FUNCTION hse_scheduler.enqueue_webhook('${rows[0]!.id}')`,
      );
      await to.query('COMMIT');
      webhooks++;
      const auth = Object.keys(given).filter((k) => /^(authorization|apikey)$/i.test(k));
      if (target === 'url' && auth.length) warn(`Webhook "${t.name}": its ${auth.join(' and ')} header was left out (it may hold a Supabase key). If the receiver needs it, add it in Jobs & Webhooks.`);
      if (/^get$/i.test(method)) warn(`Webhook "${t.name}" used GET: here it sends POST.`);
      if (target === 'function' && !here) warn(`Webhook "${t.name}" (on ${t.table}) calls the function "${fn}", which is not here: it is OFF until you add that function (Jobs & Webhooks).`);
    } catch (e) {
      await to.query('ROLLBACK').catch(() => {});
      warn(`Webhook "${t.name}" on ${t.table} was not copied: ${clean(e, null)}`);
    }
  }
  if (webhooks) warn(`${webhooks} database webhook${webhooks === 1 ? '' : 's'} copied: they send the same {type, table, record, old_record} and are signed (X-HSE-Signature).`);

  if (await exists(from, 'cron.job')) {
    const { rows } = await from.query<{ jobid: number; jobname: string | null; schedule: string; command: string; active: boolean }>(
      'SELECT jobid, jobname, schedule, command, active FROM cron.job ORDER BY jobid',
    );
    for (const j of rows) {
      const name = jobName(j.jobname ?? `job-${j.jobid}`);
      try {
        const p = preview(j.schedule, 'UTC', 1);
        if ('error' in p) throw new Error(`the schedule "${j.schedule}" can't be used (${p.error})`);
        const http = /\bnet\.http_(post|get)\b|supabase_functions\.http_request/i.exec(j.command);
        const lit = /'(https?:\/\/[^']+)'/.exec(j.command)?.[1];
        let row: unknown[];
        if (!http) {
          row = ['sql', j.command, null, null, 'POST', j.active];
        } else {
          if (!lit) throw new Error('it calls a web address built in code: set it up again in Jobs & Webhooks');
          const fn = FN_URL.exec(lit)?.[1]?.toLowerCase();
          if (!fn) checkUrl(lit);
          row = fn ? ['function', null, fn, null, 'POST', false] : ['url', null, null, lit, /http_get/i.test(http[0]) ? 'GET' : 'POST', false];
          warn(`Job "${name}" calls ${lit}. It is OFF: check its body and headers in Jobs & Webhooks, then turn it on.`);
        }
        await to.query(
          `INSERT INTO hse_scheduler.jobs (name, schedule, timezone, action, sql, function_name, url, method, headers, timeout_s, enabled)
           VALUES ($1, $2, 'UTC', $3, $4, $5, $6, $7, '{}', 30, $8)`,
          [name, j.schedule.trim().replace(/\s+/g, ' '), ...row],
        );
        jobs++;
      } catch (e) {
        warn(`Scheduled job "${name}" was not copied: ${clean(e, null)}`);
      }
    }
    if (jobs) warn(`${jobs} scheduled job${jobs === 1 ? '' : 's'} copied (times are UTC, as in Supabase). SQL jobs run as the service role here: a job that needs more rights fails: check its history.`);
  }
  return { webhooks, jobs };
}

// ---------------------------------------------------------------- old addresses
/** The addresses the source project answers at. */
function sourceHosts(src: Source): string[] {
  const ref = projectRefOf(src.files?.base, src.user);
  return [...new Set([src.files?.base, ref && `https://${ref}.supabase.co`, ref && `https://${ref}.storage.supabase.co`].filter((x): x is string => !!x))];
}

/** Links to the source's public files, kept in the app's own rows, now point at the copies here. */
async function moveFileLinks(src: Source, to: pg.Client, schemas: string[], target: EnvKeyInput, warn: (s: string) => void) {
  const hosts = sourceHosts(src);
  const path = '/storage/v1/object/public/';
  const here = `${config.apiBaseUrl}/p/${target.ref}${path}`;
  const { rows: cols } = await to.query<{ s: string; t: string; c: string; type: string }>(
    `SELECT n.nspname AS s, c.relname AS t, a.attname AS c, format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY($1) AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
        AND a.atttypid = ANY ('{text,varchar,json,jsonb,text[],varchar[],jsonb[]}'::regtype[]) ORDER BY 1, 2, a.attnum`,
    [schemas],
  );
  const changed: string[] = [];
  const left: string[] = [];
  // the app's own triggers (updated_at, notifications) are not for this change
  await to.query(`SET session_replication_role = 'replica'`);
  try {
    for (const { s, t, c, type } of cols) {
      const col = ident(c);
      try {
        const value = hosts.reduce((v, _, i) => `replace(${v}, $${i + 2}, $1)`, `${col}::text`);
        const has = hosts.map((_, i) => `strpos(${col}::text, $${i + 2}) > 0`).join(' OR ');
        const r = await to.query(`UPDATE ${table(s, t)} SET ${col} = (${value})::${type} WHERE ${has}`, [here, ...hosts.map((h) => h + path)]);
        if (r.rowCount) changed.push(`${s}.${t}.${c} (${r.rowCount})`);
      } catch (e) {
        warn(`File links in ${s}.${t}.${c} still point to Supabase: ${(e as Error).message}`);
        continue;
      }
      const rest = await to.query(`SELECT 1 FROM ${table(s, t)} WHERE ${hosts.map((_, i) => `strpos(${col}::text, $${i + 1}) > 0`).join(' OR ')} LIMIT 1`, hosts);
      if (rest.rowCount) left.push(`${s}.${t}.${c}`);
    }
  } finally {
    await to.query(`SET session_replication_role = 'origin'`);
  }
  if (changed.length) warn(`File links switched to this server (rows): ${changed.join(', ')}. They use ${config.apiBaseUrl}: if that address changes later, these links have to change too.`);
  if (left.length) warn(`Some values still mention your Supabase address (not public file links): ${left.join(', ')}.`);
}

/** Code that has the source's address written in it is not changed, only named. */
async function oldAddressInCode(src: Source, to: pg.Client, schemas: string[], warn: (s: string) => void) {
  const hosts = sourceHosts(src);
  if (!hosts.length) return;
  const { rows } = await to.query<{ n: string }>(
    `SELECT 'function ' || p.oid::regproc::text AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ANY($1) AND EXISTS (SELECT 1 FROM unnest($2::text[]) h WHERE strpos(p.prosrc, h) > 0)
     UNION ALL
     SELECT 'Edge Function ' || name FROM hse_dashboard.functions WHERE EXISTS (SELECT 1 FROM unnest($2::text[]) h WHERE strpos(draft, h) > 0) ORDER BY 1`,
    [schemas, hosts],
  );
  if (rows.length) warn(`Your Supabase address is written in the code of: ${rows.map((r) => r.n).join(', ')}. Change it there.`);
}

// ---------------------------------------------------------------- the whole thing
export interface Result {
  tables: number;
  users: number;
  buckets: number;
  files: number;
  functions: number;
  webhooks: number;
  jobs: number;
}

/** Fills the new environment (already set up and empty) from the source. */
export async function importInto(
  src: Source,
  dbName: string,
  target: EnvKeyInput,
  step: (s: string) => void,
  warn: (s: string) => void,
): Promise<Result> {
  let from = await connect(src);
  const u = new URL(config.databaseUrl);
  u.pathname = `/${encodeURIComponent(dbName)}`;
  const to = new pg.Client({ connectionString: u.toString(), application_name: 'hse-dashboard-setup' });
  to.on('error', () => {});
  try {
    await to.connect();
    await to.query(`SET hse.capture = 'off'`);
    /** Runs one statement in the new database; if it fails, says so and carries on. */
    const tryRun = async (sql: string, what: string) => {
      try {
        await to.query(sql);
        return true;
      } catch (e) {
        warn(`${what}: ${(e as Error).message}`);
        return false;
      }
    };

    // one moment in time for users, tables and rows, even if the app keeps writing meanwhile
    let snapshot: string | null = null;
    await from.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    try {
      snapshot = (await from.query('SELECT pg_catalog.pg_export_snapshot() AS s')).rows[0].s;
    } catch {
      await from.query('ROLLBACK');
      warn('The copy was not taken at a single moment: avoid changes in the source while importing.');
    }

    step('preparing extensions');
    const available = new Set((await to.query('SELECT name FROM pg_available_extensions')).rows.map((r) => r.name as string));
    const ext = await from.query<{ extname: string; schema: string }>(
      `SELECT e.extname, n.nspname AS schema FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace`,
    );
    for (const e of ext.rows) {
      if (SKIP_EXTENSIONS.includes(e.extname) || !available.has(e.extname)) continue;
      await to.query(`CREATE SCHEMA IF NOT EXISTS ${ident(e.schema)}`).catch(() => {});
      await tryRun(`CREATE EXTENSION IF NOT EXISTS ${ident(e.extname)} WITH SCHEMA ${ident(e.schema)} CASCADE`, `Extension ${e.extname}`);
    }

    step('copying users');
    const users = await copyUsers(from, to, keysOf(target).auth, warn);

    const schemas = await appSchemas(from);
    const roles = new Set((await to.query('SELECT rolname FROM pg_roles')).rows.map((r) => r.rolname as string));
    // The source's own grants decide who may use each table, not this server's defaults for new ones.
    const defaults = (verb: 'GRANT' | 'REVOKE') => {
      const word = verb === 'GRANT' ? 'TO' : 'FROM';
      const pre = `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public ${verb}`;
      return `${pre} SELECT, INSERT, UPDATE, DELETE ON TABLES ${word} authenticated, service_role;
              ${pre} USAGE, SELECT ON SEQUENCES ${word} authenticated, service_role;
              ${pre} EXECUTE ON FUNCTIONS ${word} authenticated, service_role;`;
    };
    if (schemas.length) {
      await to.query(defaults('REVOKE'));
      try {
        step('creating tables, views and functions');
        for (const e of await pipeSection(src, dbName, 'pre-data', schemas, snapshot, roles)) warn(e);
        step('copying the data');
        await pipeSection(src, dbName, 'data', schemas, snapshot, roles);
        step('adding indexes, links and access rules');
        // a webhook that was switched off: its trigger isn't made here (copyAutomations converts it), so it can't be switched off either
        const hooks = (await webhookTriggers(from)).map((t) => `trigger "${t.name}" for table "${t.table}" does not exist`);
        for (const e of await pipeSection(src, dbName, 'post-data', schemas, snapshot, roles)) if (!hooks.some((h) => e.endsWith(h))) warn(e);
      } finally {
        await to.query(defaults('GRANT'));
      }
    }

    step('checking the data');
    const tables = await appTables(from, schemas);
    for (const t of tables) {
      const count = `SELECT count(*)::text AS n FROM ${table(t.s, t.t)}`;
      if (snapshot) await from.query('SAVEPOINT counting'); // one count that fails must not end the whole reading
      try {
        const [a, b] = [(await from.query(count)).rows[0].n, (await to.query(count)).rows[0].n];
        if (a !== b) warn(`Table ${t.s}.${t.t}: ${a} rows in the source, ${b} here.`);
      } catch (e) {
        if (snapshot) await from.query('ROLLBACK TO SAVEPOINT counting');
        warn(`Table ${t.s}.${t.t} could not be checked: ${(e as Error).message}`);
      }
    }

    // This server switches access rules on for new tables: say which ones that closes.
    const open = await from.query<{ t: string }>(
      `SELECT n.nspname || '.' || c.relname AS t FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = ANY($1) AND c.relkind IN ('r', 'p') AND NOT c.relrowsecurity ORDER BY 1`,
      [schemas],
    );
    const closed = await to.query<{ t: string }>(
      `SELECT n.nspname || '.' || c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname || '.' || c.relname = ANY($1) AND c.relrowsecurity ORDER BY 1`,
      [open.rows.map((r) => r.t)],
    );
    if (closed.rows.length)
      warn(
        `Access rules were OFF in Supabase for: ${closed.rows.map((r) => r.t).join(', ')}. Here they are ON, so your app sees no rows there until you add a rule (Database → Access rules).`,
      );

    // Copied as they were, but said out loud: rules that let anyone in, signed in or not.
    const anyone = await to.query<{ t: string; writes: boolean }>(
      `SELECT schemaname || '.' || tablename AS t, bool_or(cmd <> 'SELECT') AS writes FROM pg_policies
        WHERE schemaname = ANY($1) AND permissive = 'PERMISSIVE' AND roles && ARRAY['public', 'anon']::name[]
          AND coalesce(qual, 'true') = 'true' AND coalesce(with_check, 'true') = 'true'
          AND has_table_privilege('anon', format('%I.%I', schemaname, tablename),
                CASE cmd WHEN 'ALL' THEN 'SELECT, INSERT, UPDATE, DELETE' ELSE cmd END)
        GROUP BY 1 ORDER BY 1`,
      [schemas],
    );
    const list = (writes: boolean) => anyone.rows.filter((r) => r.writes === writes).map((r) => r.t).join(', ');
    if (list(true))
      warn(
        `OPEN TO EVERYONE: anyone with your app's public key can add, change or delete rows, without signing in, in: ${list(true)}. The rules were like this at Supabase. Fix them in Access rules before your app goes online.`,
      );
    if (list(false)) warn(`Anyone can read, without signing in: ${list(false)}. Fine for a catalog, not for personal data (Access rules).`);

    // Functions that run "as their owner" get the limited owner, not the database superuser.
    for (const s of schemas) {
      await to.query(`GRANT USAGE ON SCHEMA ${ident(s)} TO hse_definer`).catch(() => {});
      await to.query(`GRANT ALL ON ALL TABLES IN SCHEMA ${ident(s)} TO hse_definer`).catch(() => {});
      await to.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA ${ident(s)} TO hse_definer`).catch(() => {});
    }
    const definers = await to.query<{ f: string; inner: boolean }>(
      `SELECT p.oid::regprocedure::text AS f, p.prosrc ~* '\\m(auth\\.(users|identities)|storage\\.(objects|buckets))\\M' AS inner
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE p.prosecdef AND n.nspname = ANY($1)
          AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`,
      [schemas],
    );
    for (const d of definers.rows) {
      // one that reads the users or files tables needs full rights, as the owner has at Supabase
      if (d.inner) warn(`Function ${d.f} reads the users or files tables and runs with FULL database rights here (more than it had at Supabase). The security check lists it: review who may call it.`);
      else await tryRun(`ALTER FUNCTION ${d.f} OWNER TO hse_definer`, `Function ${d.f}`);
    }

    // what lives on Supabase's own tables: sign-up triggers, file rules, realtime
    step('adding sign-up triggers, file rules and realtime');
    const policies = await from.query(
      `SELECT schemaname, tablename, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check FROM pg_catalog.pg_policies
        WHERE (schemaname = 'storage' AND tablename IN ('objects', 'buckets')) OR (schemaname = 'realtime' AND tablename = 'messages')`,
    );
    for (const p of policies.rows) await tryRun(policySql(p), `Access rule "${p.policyname}" on ${p.schemaname}.${p.tablename}`);
    await from.end().catch(() => {});
    const { files, buckets } = await copyFiles(src, to, target, warn, step);
    from = await reconnect(src);
    if (files) {
      step('switching file links to this server');
      await moveFileLinks(src, to, schemas, target, warn);
    }
    // after the users and files are in, so none of these run for the copied ones
    const triggers = await from.query<{ name: string; rel: string; def: string }>(
      `SELECT t.tgname AS name, c.oid::regclass::text AS rel, pg_catalog.pg_get_triggerdef(t.oid) AS def
         FROM pg_catalog.pg_trigger t
         JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
         JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
        WHERE NOT t.tgisinternal AND n.nspname IN ('auth', 'storage') AND pn.nspname = ANY($1)`,
      [schemas],
    );
    for (const t of triggers.rows) await tryRun(t.def, `Trigger "${t.name}" on ${t.rel}`);
    const published = await from.query<{ schemaname: string; tablename: string }>(
      `SELECT schemaname, tablename FROM pg_catalog.pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = ANY($1)`,
      [schemas],
    );
    for (const t of published.rows)
      await tryRun(`ALTER PUBLICATION supabase_realtime ADD TABLE ${table(t.schemaname, t.tablename)}`, `Realtime on ${t.schemaname}.${t.tablename}`);

    // what Supabase keeps outside the database, then what only works once the functions are here
    let fnNames: string[] = [];
    if (src.cloud) {
      try {
        fnNames = await copyFunctions(src.cloud, to, target, warn, step);
      } catch (e) {
        warn(`Edge Functions were not copied: ${clean(e, src)}`);
      }
      try {
        step('copying sign-in settings');
        await copySettings(src.cloud, target, warn);
      } catch (e) {
        warn(`Sign-in settings were not copied: ${clean(e, src)}`);
      }
    }
    step('copying webhooks and scheduled jobs');
    const auto = await copyAutomations(from, to, new Set(fnNames), warn);

    await oldAddressInCode(src, to, schemas, warn);

    const other = schemas.filter((s) => s !== 'public');
    if (other.length) warn(`Other schemas (${other.join(', ')}): to reach them through the API, allow them in Database → Schemas.`);
    warn(`Not copied (set them up here): ${src.cloud ? '' : 'sign-in settings and email texts, Edge Functions and their secrets, '}Vault secrets, Realtime settings.`);
    await to.query(`NOTIFY pgrst, 'reload schema'`);
    return { tables: tables.length, users, buckets, files, functions: fnNames.length, ...auto };
  } finally {
    await from.end().catch(() => {});
    await to.end().catch(() => {});
  }
}
