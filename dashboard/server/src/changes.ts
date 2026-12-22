// Moving changes between a project's environments (docs/TECHNICAL.md, "Moving changes"):
// dev → staging → production (dev → production when there is no staging).
//
//   database structure: every change made from the dashboard is recorded in the environment's
//     hse_platform.schema_changes (db/migrations/014). "Promote" runs the missing ones in the next
//     environment, in one transaction, after a backup of that database.
//   function code: the live version is copied to the next environment as a new version there.
// Data (users, rows, files) is never copied.
import type { FastifyInstance, FastifyReply } from 'fastify';
import { spawn } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { logActivity, requireAdmin } from './admin-auth.js';
import { config } from './config.js';
import { controlPool, projects } from './db.js';
import { bad, notFound } from './errors.js';
import { publish } from './functions-store.js';
import type { Env } from './projects.js';
import { saveVersion } from './routes/functions.js';

const ORDER = ['dev', 'staging', 'production'] as const;
type Kind = (typeof ORDER)[number];
export const BACKUP_DIR = process.env.PROMOTE_BACKUP_DIR ?? '/data/backups';
const KEEP_BACKUPS = 10;
const VERSION_RE = /^[0-9]{8}-[0-9]{6}-[0-9a-f]{6}$/;
// A transaction inside a change would end the promotion's own transaction half-way.
// (Function bodies, strings and comments are left out first: a body's BEGIN … END is fine.)
export function hasTxControl(sql: string): boolean {
  const bare = sql
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$\1\$/g, ' ')
    .replace(/'(?:[^']|'')*'/g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  return /(^|;)\s*(BEGIN|COMMIT|ROLLBACK|START\s+TRANSACTION|END|SAVEPOINT|RELEASE)\b/i.test(bare) || /\bCONCURRENTLY\b/i.test(bare);
}

interface EnvInfo {
  ref: string;
  kind: Kind;
  dbName: string;
  isDefault: boolean;
}
export interface ChangeRow {
  version: string;
  name: string | null;
  statements: string[];
  origin: 'local' | 'promoted' | 'copied';
  from_env: string | null;
  by_admin: string | null;
  created_at: Date;
  applied_at: Date;
  ignored_at: Date | null;
}

// ---------------------------------------------------------------- environments of a project
async function projectEnvs(projectRef: string): Promise<{ name: string; envs: EnvInfo[] }> {
  const { rows } = await controlPool.query<{ name: string; ref: string; kind: Kind; db_name: string; is_default: boolean }>(
    `SELECT p.name, e.ref, e.kind, e.db_name, e.is_default FROM hse_platform.projects p JOIN hse_platform.environments e ON e.project_id = p.id
      WHERE p.ref = $1 AND (e.status = 'ready' OR e.is_default)`,
    [projectRef],
  );
  return {
    name: rows[0]?.name ?? projectRef,
    envs: rows.map((r) => ({ ref: r.ref, kind: r.kind, dbName: r.db_name, isDefault: r.is_default })).sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind)),
  };
}
const nextOf = (envs: EnvInfo[], ref: string) => envs[envs.findIndex((e) => e.ref === ref) + 1] ?? null;

async function envOf(ref: string): Promise<Env> {
  const env = await projects.resolve(ref);
  if (!env) throw notFound(`Environment ${ref} not found`);
  return env;
}
async function changesIn(env: Env): Promise<ChangeRow[]> {
  const { rows } = await env.pool
    .query<ChangeRow>(
      `SELECT version, name, statements, origin, from_env, by_admin, created_at, applied_at, ignored_at
         FROM hse_platform.schema_changes ORDER BY created_at, id`,
    )
    .catch(() => ({ rows: [] as ChangeRow[] }));
  return rows;
}
/** What promoting from → to would run: the changes of `from` that `to` doesn't have yet. */
function missing(from: ChangeRow[], to: ChangeRow[]): ChangeRow[] {
  const there = new Set(to.map((c) => c.version));
  return from.filter((c) => !c.ignored_at && !there.has(c.version));
}

// ---------------------------------------------------------------- database tools (pg_dump / psql)
export function dbArgs(dbName: string): { env: NodeJS.ProcessEnv; args: string[] } {
  const u = new URL(config.databaseUrl);
  return {
    env: { ...process.env, PGPASSWORD: decodeURIComponent(u.password), PGAPPNAME: 'hse-dashboard-setup' },
    args: ['-h', u.hostname, '-p', u.port || '5432', '-U', decodeURIComponent(u.username), '-d', dbName],
  };
}
export function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    p.stdout.on('data', (d: Buffer) => out.push(d));
    p.stderr.on('data', (d: Buffer) => err.push(d));
    p.on('error', reject);
    p.on('close', (code) =>
      code === 0 ? resolve(Buffer.concat(out).toString()) : reject(new Error(Buffer.concat(err).toString().trim().slice(0, 1500) || `${cmd} failed (${code})`)),
    );
    p.stdin.end(input ?? '');
  });
}

/** A full copy of an environment's database, kept next to the dashboard (the last 10 per environment). */
export async function backupEnv(env: EnvInfo, why: string): Promise<string> {
  const dir = join(BACKUP_DIR, env.ref);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');
  const file = `${stamp}-${why}.dump`;
  const { env: e, args } = dbArgs(env.dbName);
  await run('pg_dump', [...args, '-Fc', '-Z', '6', '-f', join(dir, file)], e);
  // the copy taken before deleting an environment is never pruned (the only one left of it)
  const all = (await readdir(dir)).filter((f) => f.endsWith('.dump') && !f.includes('before-delete')).sort();
  for (const old of all.slice(0, Math.max(0, all.length - KEEP_BACKUPS))) await rm(join(dir, old), { force: true });
  return file;
}

// The app's own schemas: everything except the stack's.
const STACK_SCHEMAS = ['auth', 'storage', 'realtime', 'extensions', 'messaging', 'graphql', 'graphql_public', 'vault', 'information_schema'];
export const policySql = (p: { schemaname: string; tablename: string; policyname: string; permissive: string; roles: string[]; cmd: string; qual: string | null; with_check: string | null }) =>
  `DROP POLICY IF EXISTS "${p.policyname.replace(/"/g, '""')}" ON "${p.schemaname}"."${p.tablename}";\n` +
  `CREATE POLICY "${p.policyname.replace(/"/g, '""')}" ON "${p.schemaname}"."${p.tablename}" AS ${p.permissive} FOR ${p.cmd} TO ${p.roles
    .map((r) => (r === 'public' ? 'public' : `"${r.replace(/"/g, '""')}"`))
    .join(', ')}${p.qual ? ` USING (${p.qual})` : ''}${p.with_check ? ` WITH CHECK (${p.with_check})` : ''};`;

/**
 * A new dev / staging starts with the same structure as the project's production (tables, views,
 * functions, access rules, file rules, realtime switches), without any data, so changes made in
 * it can later be promoted back.
 */
export async function copyStructure(fromDb: string, toDb: string, fromRef: string): Promise<number> {
  const src = new pg.Client({ connectionString: withDb(fromDb), application_name: 'hse-dashboard-setup' });
  await src.connect();
  let schemas: string[];
  let extra: string[] = [];
  let history: ChangeRow[] = [];
  try {
    schemas = (
      await src.query<{ n: string }>(
        `SELECT nspname AS n FROM pg_namespace WHERE nspname !~ '^(pg_|hse_)' AND NOT (nspname = ANY($1)) ORDER BY 1`,
        [STACK_SCHEMAS],
      )
    ).rows.map((r) => r.n);
    const tables = await src.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace WHERE s.nspname = ANY($1) AND c.relkind IN ('r','p','v','m','f'))
            + (SELECT count(*) FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace WHERE s.nspname = ANY($1)
                AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e'))
            + (SELECT count(*) FROM pg_type t JOIN pg_namespace s ON s.oid = t.typnamespace WHERE s.nspname = ANY($1) AND t.typtype = 'e')
            AS n`,
      [schemas],
    );
    if (!Number(tables.rows[0]?.n)) return 0; // nothing to copy yet (no tables, functions or enums)
    const pol = await src.query(
      `SELECT schemaname, tablename, policyname, permissive, roles::text[] AS roles, cmd, qual, with_check FROM pg_policies
        WHERE (schemaname, tablename) IN (('storage','objects'), ('realtime','messages'))`,
    );
    extra = pol.rows.map(policySql);
    const pub = await src.query<{ s: string; t: string }>(
      `SELECT schemaname AS s, tablename AS t FROM pg_publication_tables WHERE pubname = 'supabase_realtime' AND schemaname = ANY($1)`,
      [schemas],
    );
    extra.push(...pub.rows.map((r) => `ALTER PUBLICATION supabase_realtime ADD TABLE "${r.s}"."${r.t}";`));
    // functions that run as the owner with limited rights keep that owner (the dump has no owners)
    await src.query(`SET search_path = ''`); // names come out with their schema (the dump runs that way too)
    const definers = await src.query<{ f: string }>(
      `SELECT p.oid::regprocedure::text AS f FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ANY($1) AND pg_get_userbyid(p.proowner) = 'hse_definer'`,
      [schemas],
    );
    extra.push(...definers.rows.map((r) => `ALTER FUNCTION ${r.f} OWNER TO hse_definer;`));
    history = (
      await src.query<ChangeRow>(
        `SELECT version, name, statements, origin, from_env, by_admin, created_at, applied_at, ignored_at FROM hse_platform.schema_changes WHERE ignored_at IS NULL`,
      )
    ).rows;
  } finally {
    await src.end().catch(() => {});
  }

  const { env, args } = dbArgs(fromDb);
  let dump = await run('pg_dump', [...args, '--schema-only', '--no-owner', ...schemas.flatMap((s) => ['-n', s])], env);
  // webhooks are settings that point at this environment's own records: not copied
  dump = dump.replace(/^CREATE TRIGGER hse_wh_\w+ .*$/gm, '-- (webhook trigger: not copied)');
  // a new environment already has some schemas (public, from the install)
  dump = dump.replace(/^CREATE SCHEMA (?!IF NOT EXISTS)/gm, 'CREATE SCHEMA IF NOT EXISTS ');
  const to = dbArgs(toDb);
  await run('psql', [...to.args, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-1', '-f', '-'], to.env, `${dump}\n${extra.join('\n')}\n`);

  // what production already has counts as "already there" in the copy
  const dst = new pg.Client({ connectionString: withDb(toDb), application_name: 'hse-dashboard-setup' });
  await dst.connect();
  try {
    for (const h of history)
      await dst.query(
        `INSERT INTO hse_platform.schema_changes (version, name, statements, origin, from_env, created_at) VALUES ($1,$2,$3,'copied',$4,$5)
         ON CONFLICT (version) DO NOTHING`,
        [h.version, h.name, h.statements, fromRef, h.created_at],
      );
    await dst.query(`NOTIFY pgrst, 'reload schema'`);
  } finally {
    await dst.end().catch(() => {});
  }
  return schemas.length;
}
function withDb(dbName: string): string {
  const u = new URL(config.databaseUrl);
  u.pathname = `/${encodeURIComponent(dbName)}`;
  return u.toString();
}

// ---------------------------------------------------------------- promoting
async function promoteChanges(from: EnvInfo, to: EnvInfo, expected: string[] | undefined, by: string) {
  const [src, dst] = await Promise.all([envOf(from.ref), envOf(to.ref)]);
  const todo = missing(await changesIn(src), await changesIn(dst));
  if (!todo.length) throw bad(`${to.ref} already has every change of ${from.ref}`);
  if (expected && (expected.length !== todo.length || todo.some((c, i) => c.version !== expected[i])))
    throw bad('The list of changes changed meanwhile: look at it again, then promote');
  const bad1 = todo.find((c) => c.statements.some(hasTxControl));
  if (bad1)
    throw bad(
      `Change ${bad1.name ?? bad1.version} has its own BEGIN / COMMIT (or CONCURRENTLY), which can't run inside the promotion: edit its SQL first`,
    );

  const backup = await backupEnv(to, `before-promote-from-${from.kind}`);
  const c = new pg.Client({ connectionString: withDb(to.dbName), application_name: 'hse-dashboard-promote', statement_timeout: 300_000 });
  await c.connect();
  let current: ChangeRow | null = null;
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL hse.capture = 'off'`);
    for (const ch of todo) {
      current = ch;
      for (const s of ch.statements) await c.query(s);
      await c.query(
        `INSERT INTO hse_platform.schema_changes (version, name, statements, origin, from_env, by_admin, created_at)
         VALUES ($1, $2, $3, 'promoted', $4, $5, $6)`,
        [ch.version, ch.name, ch.statements, from.ref, by, ch.created_at],
      );
    }
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw bad(`Nothing was changed in ${to.ref}. Change "${current?.name ?? current?.version}" failed there: ${(e as Error).message}`);
  } finally {
    await c.query(`NOTIFY pgrst, 'reload schema'`).catch(() => {});
    await c.end().catch(() => {});
  }
  return { applied: todo.length, backup };
}

async function functionsIn(env: Env) {
  const { rows } = await env.pool
    .query<{ name: string; version: number | null; source: string | null }>(
      `SELECT f.name, f.active_version AS version, v.source FROM hse_dashboard.functions f
         LEFT JOIN hse_dashboard.function_versions v ON v.name = f.name AND v.version = f.active_version ORDER BY f.name`,
    )
    .catch(() => ({ rows: [] }));
  return rows;
}

async function promoteFunction(name: string, from: EnvInfo, to: EnvInfo, by: string) {
  const src = await envOf(from.ref);
  const { rows } = await src.pool.query<{
    access: string;
    timeout_s: number;
    memory_mb: number;
    service_key: boolean;
    source: string | null;
    compiled: string | null;
  }>(
    `SELECT f.access, f.timeout_s, f.memory_mb, f.service_key, v.source, v.compiled FROM hse_dashboard.functions f
       LEFT JOIN hse_dashboard.function_versions v ON v.name = f.name AND v.version = f.active_version WHERE f.name = $1`,
    [name],
  );
  const f = rows[0];
  if (!f) throw notFound(`No function "${name}" in ${from.ref}`);
  if (!f.source || !f.compiled) throw bad(`"${name}" is not deployed in ${from.ref}`);
  const srcSecrets = (await src.pool.query<{ key: string }>('SELECT key FROM hse_dashboard.function_secrets WHERE name = $1', [name])).rows.map((r) => r.key);
  const dst = await envOf(to.ref);
  return projects.run(dst, async () => {
    await projects.pool.query(
      `INSERT INTO hse_dashboard.functions (name, access, timeout_s, memory_mb, service_key, draft) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (name) DO NOTHING`,
      [name, f.access, f.timeout_s, f.memory_mb, f.service_key, f.source],
    );
    const version = await saveVersion(name, f.source!, f.compiled!, by);
    await publish();
    const have = new Set((await projects.pool.query<{ key: string }>('SELECT key FROM hse_dashboard.function_secrets WHERE name = $1', [name])).rows.map((r) => r.key));
    return { version, missingSecrets: srcSecrets.filter((k) => !have.has(k)) };
  });
}

// ---------------------------------------------------------------- routes
export async function changeRoutes(app: FastifyInstance): Promise<void> {
  const here = async () => {
    const cur = projects.current();
    const p = await projectEnvs(cur.projectRef);
    const me = p.envs.find((e) => e.ref === cur.ref);
    if (!me) throw notFound('Environment not found');
    return { cur, me, ...p };
  };
  const pair = async (b: { from?: unknown; to?: unknown }) => {
    const { envs } = await here();
    const from = envs.find((e) => e.ref === b.from);
    const to = envs.find((e) => e.ref === b.to);
    if (!from || !to) throw bad('Pick two environments of this project');
    if (nextOf(envs, from.ref)?.ref !== to.ref)
      throw bad(`Changes go ${envs.map((e) => e.kind).join(' → ')}: ${from.ref} can only be promoted to ${nextOf(envs, from.ref)?.ref ?? 'nothing (it is the last)'}`);
    return { from, to };
  };

  // Everything the Changes page shows, for the project the dashboard is in.
  app.get('/api/changes', async () => {
    const { cur, name, envs } = await here();
    const per = await Promise.all(
      envs.map(async (e) => {
        const env = await envOf(e.ref);
        const dir = join(BACKUP_DIR, e.ref);
        const files = await readdir(dir).catch(() => [] as string[]);
        const backups = await Promise.all(
          files
            .filter((f) => f.endsWith('.dump'))
            .sort()
            .reverse()
            .map(async (f) => ({ file: f, size: (await stat(join(dir, f)).catch(() => ({ size: 0 }))).size })),
        );
        return { e, changes: await changesIn(env), functions: await functionsIn(env), backups };
      }),
    );
    const versions = new Map<string, { version: string; name: string | null; statements: string[]; created_at: Date; in: Record<string, unknown> }>();
    for (const { e, changes } of per)
      for (const c of changes) {
        const v = versions.get(c.version) ?? { version: c.version, name: c.name, statements: c.statements, created_at: c.created_at, in: {} };
        if (e.kind === 'dev' || !versions.has(c.version)) Object.assign(v, { name: c.name ?? v.name, statements: c.statements });
        v.in[e.ref] = { origin: c.origin, from_env: c.from_env, by_admin: c.by_admin, applied_at: c.applied_at, ignored_at: c.ignored_at };
        versions.set(c.version, v);
      }
    const fns = new Map<string, Record<string, { version: number | null; same: string | null }>>();
    for (const { e, functions } of per)
      for (const f of functions) {
        const m = fns.get(f.name) ?? {};
        m[e.ref] = { version: f.version, same: f.source };
        fns.set(f.name, m);
      }
    return {
      project: { ref: cur.projectRef, name },
      current: cur.ref,
      envs: envs.map((e) => ({ ref: e.ref, kind: e.kind, isDefault: e.isDefault, next: nextOf(envs, e.ref)?.ref ?? null })),
      changes: [...versions.values()].sort((a, b) => +new Date(a.created_at) - +new Date(b.created_at)),
      // which environments have the same live code (compared, not sent)
      functions: [...fns.entries()].map(([fname, m]) => {
        const out: Record<string, { version: number | null; same_as: string[] }> = {};
        for (const [ref, x] of Object.entries(m))
          out[ref] = { version: x.version, same_as: Object.entries(m).filter(([r, y]) => r !== ref && x.same !== null && y.same === x.same).map(([r]) => r) };
        return { name: fname, in: out };
      }),
      backups: Object.fromEntries(per.map(({ e, backups }) => [e.ref, backups])),
    };
  });

  app.post('/api/changes/promote', async (req) => {
    const b = (req.body ?? {}) as { from?: string; to?: string; versions?: unknown };
    const { from, to } = await pair(b);
    const expected = Array.isArray(b.versions) ? b.versions.map(String) : undefined;
    const r = await promoteChanges(from, to, expected, requireAdmin(req).email);
    await logActivity(req, 'changes_promoted', `${from.ref} → ${to.ref}: ${r.applied} change${r.applied > 1 ? 's' : ''} (backup ${r.backup})`);
    return r;
  });

  app.post('/api/changes/functions/:name/promote', async (req) => {
    const name = (req.params as { name: string }).name;
    const { from, to } = await pair((req.body ?? {}) as { from?: string; to?: string });
    const r = await promoteFunction(name, from, to, requireAdmin(req).email);
    await logActivity(req, 'function_promoted', `${name}: ${from.ref} → ${to.ref} (v${r.version})`);
    return r;
  });

  // Name a change, edit its SQL (only while it is still only in the environment it was made in),
  // or set it aside (not promoted; elsewhere: "seen, fine").
  app.patch('/api/changes/:version', async (req) => {
    const version = (req.params as { version: string }).version;
    if (!VERSION_RE.test(version)) throw notFound('Change not found');
    const b = (req.body ?? {}) as { name?: unknown; sql?: unknown; ignored?: unknown };
    const { cur, envs } = await here();
    const env = await envOf(cur.ref);
    const row = (await env.pool.query<ChangeRow>('SELECT * FROM hse_platform.schema_changes WHERE version = $1', [version])).rows[0];
    if (!row) throw notFound('Change not found in this environment');
    if (typeof b.name === 'string') {
      await env.pool.query('UPDATE hse_platform.schema_changes SET name = $2 WHERE version = $1', [version, b.name.trim().slice(0, 200) || null]);
    }
    if (typeof b.sql === 'string') {
      const sql = b.sql.trim();
      if (!sql) throw bad('The SQL is empty: set the change aside instead');
      if (sql.length > 100_000) throw bad('The SQL is too long');
      if (row.origin !== 'local') throw bad('Only a change made in this environment can be edited');
      for (const e of envs)
        if (e.ref !== cur.ref && (await changesIn(await envOf(e.ref))).some((c) => c.version === version))
          throw bad(`Already promoted to ${e.ref}: it can't be edited any more`);
      await env.pool.query('UPDATE hse_platform.schema_changes SET statements = $2 WHERE version = $1', [version, [sql]]);
      await logActivity(req, 'change_edited', `${cur.ref}: ${row.name ?? version}`);
    }
    if (typeof b.ignored === 'boolean') {
      await env.pool.query('UPDATE hse_platform.schema_changes SET ignored_at = CASE WHEN $2 THEN now() END WHERE version = $1', [version, b.ignored]);
      await logActivity(req, b.ignored ? 'change_set_aside' : 'change_restored', `${cur.ref}: ${row.name ?? version}`);
    }
    return { ok: true };
  });

  // A promotion backup, to download (restore: docs/TECHNICAL.md).
  app.get('/api/changes/backups/:ref/:file', async (req, reply: FastifyReply) => {
    const { ref, file } = req.params as { ref: string; file: string };
    const { envs } = await here();
    if (!envs.some((e) => e.ref === ref) || !/^[0-9]{8}-[0-9]{6}-[a-z-]{1,60}\.dump$/.test(file)) throw notFound('Backup not found');
    const path = join(BACKUP_DIR, ref, file);
    const st = await stat(path).catch(() => null);
    if (!st) throw notFound('Backup not found');
    await logActivity(req, 'backup_downloaded', `${ref}/${file}`);
    reply.header('Content-Type', 'application/octet-stream').header('Content-Disposition', `attachment; filename="${ref}-${file}"`).header('Content-Length', st.size);
    return reply.send(createReadStream(path));
  });
}
