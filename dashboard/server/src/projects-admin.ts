// Projects and environments (docs/TECHNICAL.md): list, create a project, add an environment.
//
// A new environment gets its own database, set up exactly like a fresh install's:
//   1. the database (only the stack's own roles may connect) + the per-database setup (db/database.sql)
//   2. HSE Auth's tables (auth sets them up the first time it is asked about the environment)
//   3. the stack's upgrades (db/migrations, except the ones that belong to the whole server)
//   4. HSE Storage's tables, then the dashboard's own (functions)
// Each step can be repeated safely, so a failed creation can simply be retried.
import type { FastifyInstance } from 'fastify';
import { createHash } from 'node:crypto';
import { readdir, readFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { logActivity } from './admin-auth.js';
import { backupEnv, copyStructure } from './changes.js';
import { config } from './config.js';
import { controlPool, projects } from './db.js';
import { envApiKey, REF_RE } from './envkeys.js';
import { ApiError, bad, notFound } from './errors.js';
import { publish } from './functions-store.js';
import { checkPassword, EXPORT_DIR, EXPORT_FILE_RE, exportEnvironment, openUpload, restoreDatabase, restoreFileLinks, restoreFiles } from './transfer.js';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { migrate } from './migrate.js';
import { clean, importInto, inspect, parseSource, type Result, type SourceInput } from './supabase-import.js';
import type { Env } from './projects.js';

const KINDS = ['production', 'staging', 'dev'] as const;
type Kind = (typeof KINDS)[number];
const SQL_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'db');
// The stack's own logins: the only ones allowed to connect to a project database.
const SERVICE_ROLES = ['authenticator', 'hse_auth', 'hse_storage', 'hse_scheduler', 'hse_realtime', 'hse_messaging', 'hse_ai'];

const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;
const cleanName = (v: unknown) =>
  typeof v === 'string' ? [...v.replace(/[\p{Cc}\p{Cf}<>"'`]/gu, '').replace(/\s+/g, ' ').trim()].slice(0, 60).join('') : '';
/** "My Shop" → "my-shop" (empty when nothing address-safe is left, e.g. an Arabic name). */
const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/, '');
const envRef = (projectRef: string, kind: Kind) => (kind === 'production' ? projectRef : `${projectRef}-${kind}`);
const dbNameOf = (ref: string) => `hse_p_${ref.replace(/-/g, '_')}`;

interface EnvRow {
  id: string;
  ref: string;
  kind: Kind;
  db_name: string;
  is_default: boolean;
  status: 'creating' | 'ready' | 'failed' | 'archived';
  status_detail: string | null;
  created_at: Date;
  project_ref: string;
}

// ---------------------------------------------------------------- the list the functions service reads
/** _envs/index.json on the functions volume: which environments exist (it has no database). */
export async function writeEnvIndex(): Promise<void> {
  const { rows } = await controlPool.query<{ id: string; ref: string; created_at: Date; key_version: number }>(
    `SELECT id, ref, created_at, key_version FROM hse_platform.environments WHERE NOT is_default AND status = 'ready'`,
  );
  const dir = join(config.functionsBaseDir, '_envs');
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, 'index.json.tmp');
  // deleted ones: the functions service removes their logs (unless the name is in use again)
  const gone = await controlPool
    .query<{ ref: string }>(`SELECT DISTINCT ref FROM hse_platform.deleted_environments WHERE deleted_at > now() - interval '30 days'`)
    .then((r) => r.rows.map((x) => x.ref).filter((ref) => !rows.some((e) => e.ref === ref)))
    .catch(() => [] as string[]);
  await writeFile(tmp, JSON.stringify({ environments: rows.map((r) => ({ id: r.id, ref: r.ref, createdAt: r.created_at.toISOString(), keyVersion: r.key_version })), deleted: gone }), {
    mode: 0o644,
  });
  await rename(tmp, join(dir, 'index.json'));
}

// ---------------------------------------------------------------- setting up a database
async function withDb<T>(dbName: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const u = new URL(config.databaseUrl);
  u.pathname = `/${encodeURIComponent(dbName)}`;
  const c = new pg.Client({ connectionString: u.toString(), application_name: 'hse-dashboard-setup', statement_timeout: 120_000 });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end().catch(() => {});
  }
}

/** The stack's upgrades (db/migrations) in a project database; whole-server ones are skipped. */
async function applyPlatformMigrations(c: pg.Client): Promise<void> {
  await c.query(`CREATE SCHEMA IF NOT EXISTS hse_platform;
    REVOKE ALL ON SCHEMA hse_platform FROM PUBLIC;
    CREATE TABLE IF NOT EXISTS hse_platform.migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS hse_platform.project_migrations (
      version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());`);
  const done = new Set((await c.query<{ version: string }>('SELECT version FROM hse_platform.migrations')).rows.map((r) => r.version));
  const dir = join(SQL_DIR, 'migrations');
  for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    let sql = await readFile(join(dir, f), 'utf8');
    if (sql.includes('CONTROL ONLY')) continue;
    // Service passwords are global and already set; psql variables don't exist here.
    sql = sql.replace(/^ALTER ROLE \w+ PASSWORD :'\w+';$/gm, '-- (service password: already set)');
    if (/:'\w+'/.test(sql)) throw new Error(`${f} needs a value only the migration runner has`);
    await c.query('BEGIN');
    try {
      await c.query(sql);
      await c.query('INSERT INTO hse_platform.migrations (version) VALUES ($1)', [f]);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK').catch(() => {});
      throw new Error(`${f}: ${(e as Error).message}`);
    }
  }
}

/** Asks a service about the environment: the first time, it sets up its own tables there. */
async function touchService(url: string, env: Env, role: 'anon' | 'service_role', what: string): Promise<void> {
  const key = envApiKey(config.jwtSecret, env, role);
  let last = '';
  for (let i = 0; i < 20; i++) {
    const r = await fetch(url, {
      headers: { apikey: key, authorization: `Bearer ${key}`, 'x-hse-project': env.ref },
      signal: AbortSignal.timeout(30_000),
    }).catch((e: Error) => ({ ok: false, status: 0, statusText: e.message }) as Response);
    if (r.ok) return;
    last = `${r.status} ${r.statusText}`;
    await new Promise((res) => setTimeout(res, 1000)); // e.g. it hasn't seen the new environment yet
  }
  throw new Error(`${what} could not set up the environment (${last})`);
}

async function provision(row: EnvRow): Promise<void> {
  const step = (s: string) =>
    controlPool.query('UPDATE hse_platform.environments SET status_detail = $2 WHERE id = $1', [row.id, s]).catch(() => {});
  try {
    if (!/^hse_p_[a-z0-9_]{1,60}$/.test(row.db_name)) throw new Error('unexpected database name');
    await step('creating the database');
    const exists = await controlPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [row.db_name]);
    if (!exists.rowCount) await controlPool.query(`CREATE DATABASE ${ident(row.db_name)} TEMPLATE template0`);
    await controlPool.query(`REVOKE ALL ON DATABASE ${ident(row.db_name)} FROM PUBLIC`);
    await controlPool.query(`GRANT CONNECT ON DATABASE ${ident(row.db_name)} TO ${SERVICE_ROLES.map(ident).join(', ')}`);
    await withDb(row.db_name, async (c) => {
      const ready = await c.query(`SELECT 1 FROM pg_namespace WHERE nspname = 'auth'`);
      if (!ready.rowCount) await c.query(await readFile(join(SQL_DIR, 'database.sql'), 'utf8'));
    });

    // The services find it through the registry (status 'creating' included).
    await projects.refresh();
    const env = await projects.resolve(row.ref);
    if (!env) throw new Error('the new environment is not in the registry');

    await step('setting up sign-in (auth)');
    await touchService(`${config.authUrl}/settings`, env, 'anon', 'Auth');
    await step('applying the stack upgrades');
    await withDb(row.db_name, applyPlatformMigrations);
    await step('setting up file storage');
    await touchService(`${config.storageUrl}/bucket`, env, 'service_role', 'Storage');
    await step('setting up functions and messaging');
    await projects.run(env, async () => {
      await migrate(() => {});
      await projects.pool
        .query('UPDATE messaging.settings SET service_key_sha256 = $1', [
          createHash('sha256').update(envApiKey(config.jwtSecret, env, 'service_role')).digest('hex'),
        ])
        .catch(() => {});
      await publish();
    });
    if (row.kind !== 'production') {
      // same structure as production (no data), so changes made here can be promoted back
      await step('copying the structure of production');
      const prod = await controlPool.query<{ db_name: string; ref: string }>(
        `SELECT e.db_name, e.ref FROM hse_platform.environments e JOIN hse_platform.projects p ON p.id = e.project_id
          WHERE p.ref = $1 AND e.kind = 'production' AND (e.status = 'ready' OR e.is_default)`,
        [row.project_ref],
      );
      const empty = await withDb(row.db_name, (c) =>
        c.query(`SELECT count(*)::int AS n FROM hse_platform.schema_changes`).then((r) => r.rows[0].n === 0).catch(() => true),
      );
      const userTables = await withDb(row.db_name, (c) =>
        c
          .query(`SELECT count(*)::int AS n FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                   WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m')`)
          .then((r) => r.rows[0].n as number),
      );
      if (prod.rows[0] && empty && userTables === 0) await copyStructure(prod.rows[0].db_name, row.db_name, prod.rows[0].ref);
    }
    await controlPool.query(`UPDATE hse_platform.environments SET status = 'ready', status_detail = NULL WHERE id = $1`, [row.id]);
    await writeEnvIndex();
    await projects.refresh();
  } catch (e) {
    await controlPool
      .query(`UPDATE hse_platform.environments SET status = 'failed', status_detail = $2 WHERE id = $1`, [
        row.id,
        String((e as Error).message).slice(0, 1900),
      ])
      .catch(() => {});
    throw new ApiError(500, `Could not create ${row.ref}: ${(e as Error).message}`);
  }
}

async function envRow(ref: string): Promise<EnvRow | null> {
  const { rows } = await controlPool.query<EnvRow>(
    `SELECT e.id, e.ref, e.kind, e.db_name, e.is_default, e.status, e.status_detail, e.created_at, p.ref AS project_ref
       FROM hse_platform.environments e JOIN hse_platform.projects p ON p.id = e.project_id WHERE e.ref = $1`,
    [ref],
  );
  return rows[0] ?? null;
}

async function addEnvironment(projectId: string, projectRef: string, kind: Kind, importReport?: object): Promise<EnvRow> {
  const ref = envRef(projectRef, kind);
  if (!REF_RE.test(ref)) throw bad('That name is too long for an address');
  const taken = await controlPool.query('SELECT 1 FROM hse_platform.environments WHERE ref = $1 OR db_name = $2', [ref, dbNameOf(ref)]);
  if (taken.rowCount) throw bad(`The address "${ref}" is already used`);
  const { rows } = await controlPool.query<{ id: string }>(
    `INSERT INTO hse_platform.environments (project_id, kind, ref, db_name, status, status_detail, import_report)
     VALUES ($1, $2, $3, $4, 'creating', 'waiting', $5) RETURNING id`,
    [projectId, kind, ref, dbNameOf(ref), importReport ? JSON.stringify(importReport) : null],
  );
  const row = await envRow(ref);
  if (!row || row.id !== rows[0]!.id) throw new Error('environment not saved');
  await provision(row);
  return row;
}

// One creation at a time (each one runs migrations and touches every service).
let busy: Promise<unknown> = Promise.resolve();
const serial = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = busy.then(fn, fn);
  busy = run.catch(() => {});
  return run;
};

/** On start: nothing is being set up yet, so what still says so was cut off by a restart. As "failed" it can be retried or deleted. */
export async function failInterrupted(): Promise<void> {
  await controlPool.query(
    `UPDATE hse_platform.environments SET status = 'failed',
       status_detail = CASE WHEN import_report->>'state' = 'running' THEN 'Import cut off: the dashboard restarted' ELSE 'Cut off: the dashboard restarted' END,
       import_report = CASE WHEN import_report->>'state' = 'running'
         THEN import_report || jsonb_build_object('state', 'failed', 'error', 'The dashboard restarted during the import', 'at', now()) ELSE import_report END
     WHERE status = 'creating' OR (status = 'ready' AND import_report->>'state' = 'running')`,
  );
  await projects.refresh();
}

/** A copy from Supabase that didn't finish has data missing: setting it up again would only hide that. */
async function refuseHalfImported(list: EnvRow[]): Promise<void> {
  const { rowCount } = await controlPool.query(`SELECT 1 FROM hse_platform.environments WHERE id = ANY($1) AND import_report->>'state' <> 'done'`, [list.map((e) => e.id)]);
  if (rowCount) throw bad('The import from Supabase did not finish, so data is missing: delete this project and import again');
}

/** Deletes environments (already checked): a last backup, then the database, functions; files via storage. */
async function deleteEnvironments(list: EnvRow[], by: string | null): Promise<{ ref: string; backup: string | null }[]> {
  const done: { ref: string; backup: string | null }[] = [];
  for (const e of list) {
    // a failed setup may have no database at all
    const exists = (await controlPool.query('SELECT 1 FROM pg_database WHERE datname = $1', [e.db_name])).rowCount;
    const backup = exists ? await backupEnv({ ref: e.ref, kind: e.kind, dbName: e.db_name, isDefault: false }, 'before-delete') : null;
    await controlPool.query(
      `INSERT INTO hse_platform.deleted_environments (id, ref, project_ref, kind, db_name, backup_file, deleted_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
      [e.id, e.ref, e.project_ref, e.kind, e.db_name, backup, by],
    );
    await controlPool.query('DELETE FROM hse_platform.environments WHERE id = $1', [e.id]);
    if (exists) await controlPool.query(`DROP DATABASE IF EXISTS ${ident(e.db_name)} WITH (FORCE)`);
    if (REF_RE.test(e.ref)) await rm(join(config.functionsBaseDir, '_envs', e.ref), { recursive: true, force: true });
    done.push({ ref: e.ref, backup });
  }
  const left = await controlPool.query(
    'SELECT 1 FROM hse_platform.environments e JOIN hse_platform.projects p ON p.id = e.project_id WHERE p.ref = $1',
    [list[0]!.project_ref],
  );
  if (!left.rowCount) await controlPool.query('DELETE FROM hse_platform.projects WHERE ref = $1', [list[0]!.project_ref]);
  await writeEnvIndex();
  await projects.refresh();
  return done;
}

const deleteDays = (v: unknown): number | null => {
  if (v === null || v === undefined || v === 0) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 365) throw bad('Delete after: 1 to 365 days, or never');
  return n;
};

/** Archived environments whose delete date has come (checked every minute, one at a time). */
export async function deleteDueEnvironments(): Promise<void> {
  const { rows } = await controlPool
    .query<EnvRow>(
      `SELECT e.id, e.ref, e.kind, e.db_name, e.is_default, e.status, e.status_detail, e.created_at, p.ref AS project_ref
         FROM hse_platform.environments e JOIN hse_platform.projects p ON p.id = e.project_id
        WHERE e.status = 'archived' AND e.delete_at <= now() AND NOT e.is_default`,
    )
    .catch(() => ({ rows: [] as EnvRow[] }));
  for (const e of rows) {
    await serial(async () => {
      const still = await envRow(e.ref);
      if (!still || still.status !== 'archived') return;
      await deleteEnvironments([still], 'schedule');
      await controlPool
        .query(`INSERT INTO hse_dashboard.activity (admin_id, action, target, ip) VALUES (NULL, 'environment_deleted_on_schedule', $1, NULL)`, [e.ref])
        .catch(() => {});
    }).catch((err) => console.error(`scheduled delete of ${e.ref} failed: ${(err as Error).message}`));
  }
}

// ---------------------------------------------------------------- routes
export async function projectRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/projects', async () => {
    const { rows } = await controlPool
      .query<{ id: string; ref: string; name: string; created_at: string; environments: EnvRow[] }>(
        `SELECT p.id, p.ref, p.name, p.created_at,
                coalesce(json_agg(json_build_object('id', e.id, 'kind', e.kind, 'ref', e.ref, 'db_name', e.db_name, 'is_default', e.is_default,
                                                    'status', e.status, 'status_detail', e.status_detail, 'archived_at', e.archived_at, 'delete_at', e.delete_at, 'keys_reset_at', e.keys_reset_at, 'has_import_report', coalesce(e.import_report->>'state' <> 'running', false),
                                                    'half_imported', coalesce(e.import_report->>'state' <> 'done', false))
                         ORDER BY array_position(ARRAY['production','staging','dev'], e.kind)) FILTER (WHERE e.id IS NOT NULL), '[]') AS environments
           FROM hse_platform.projects p LEFT JOIN hse_platform.environments e ON e.project_id = p.id
          GROUP BY p.id ORDER BY p.created_at, p.ref`,
      )
      .catch(() => ({ rows: [] }));
    return {
      projects: rows.map((p) => ({
        ...p,
        environments: p.environments.map((e) => ({
          ...e,
          // the first project's production answers at the API root (as before projects existed)
          apiUrl: e.is_default ? config.apiBaseUrl : `${config.apiBaseUrl}/p/${e.ref}`,
        })),
      })),
    };
  });

  // A few numbers per ready environment, for the project cards on Overview.
  app.get('/api/projects/stats', async () => {
    const stats: Record<string, { users: number; tables: number; files: number; db_size: number }> = {};
    await projects.forEach(async (env) => {
      const { rows } = await projects.pool.query(
        `SELECT (SELECT count(*) FROM auth.users)::int AS users,
                (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                   WHERE n.nspname = 'public' AND c.relkind IN ('r','p'))::int AS tables,
                (SELECT count(*) FROM storage.objects)::int AS files,
                pg_database_size(current_database())::float8 AS db_size`,
      );
      stats[env.ref] = rows[0];
    }, 'project stats');
    return { stats };
  });

  // New project: its production environment, plus dev / staging if asked.
  app.post('/api/projects', async (req) => {
    const b = (req.body ?? {}) as { name?: unknown; ref?: unknown; environments?: unknown };
    const name = cleanName(b.name);
    if (!name) throw bad('Give the project a name');
    const ref = typeof b.ref === 'string' && b.ref ? b.ref : slug(name);
    if (!ref || !REF_RE.test(ref) || ref.length > 30)
      throw bad('Address name: lowercase letters, digits and dashes (max 30), e.g. "my-shop"');
    const extra = Array.isArray(b.environments) ? b.environments.filter((k): k is Kind => k === 'dev' || k === 'staging') : [];
    return serial(async () => {
      const taken = await controlPool.query(
        `SELECT 1 FROM hse_platform.projects WHERE ref = $1 UNION ALL SELECT 1 FROM hse_platform.environments WHERE ref = ANY($2)`,
        [ref, [ref, `${ref}-dev`, `${ref}-staging`]],
      );
      if (taken.rowCount) throw bad(`The address "${ref}" is already used`);
      const { rows } = await controlPool.query<{ id: string }>('INSERT INTO hse_platform.projects (ref, name) VALUES ($1, $2) RETURNING id', [
        ref,
        name,
      ]);
      await logActivity(req, 'project_created', ref);
      for (const kind of ['production', ...extra] as Kind[]) await addEnvironment(rows[0]!.id, ref, kind);
      return { ok: true, ref };
    });
  });

  // Rename (the address name stays: apps use it).
  app.patch('/api/projects/:ref', async (req) => {
    const pref = (req.params as { ref: string }).ref;
    const name = cleanName((req.body as { name?: unknown } | undefined)?.name);
    if (!name) throw bad('Give the project a name');
    const r = await controlPool.query<{ old: string }>(
      `UPDATE hse_platform.projects p SET name = $2 FROM (SELECT name AS old FROM hse_platform.projects WHERE ref = $1) o
        WHERE p.ref = $1 RETURNING o.old`,
      [pref, name],
    );
    if (!r.rowCount) throw notFound('Project not found');
    await logActivity(req, 'project_renamed', `${r.rows[0]!.old} → ${name}`);
    return { ok: true, name };
  });

  app.post('/api/projects/:ref/environments', async (req) => {
    const pref = (req.params as { ref: string }).ref;
    const kind = (req.body as { kind?: unknown } | undefined)?.kind;
    if (kind !== 'dev' && kind !== 'staging' && kind !== 'production') throw bad('Environment: dev, staging or production');
    return serial(async () => {
      const p = await controlPool.query<{ id: string }>('SELECT id FROM hse_platform.projects WHERE ref = $1', [pref]);
      if (!p.rowCount) throw notFound('Project not found');
      const has = await controlPool.query('SELECT 1 FROM hse_platform.environments WHERE project_id = $1 AND kind = $2', [p.rows[0]!.id, kind]);
      if (has.rowCount) throw bad(`This project already has ${kind}`);
      const row = await addEnvironment(p.rows[0]!.id, pref, kind);
      await logActivity(req, 'environment_created', row.ref);
      return { ok: true, ref: row.ref };
    });
  });

  // ------------------------------------------------------------ archive / restore / delete
  // Archive: kept but not served (no API, no jobs). Restore: set up again (upgrades it missed), then
  // served. Delete: archived ones, or with `active: true` also one in use (switched off first); a final
  // backup first, then the database, functions and files.
  /** All environments of a project (a project's ref is also its production's ref). */
  const envsOf = async (target: string): Promise<EnvRow[]> => {
    const { rows } = await controlPool.query<EnvRow>(
      `SELECT e.id, e.ref, e.kind, e.db_name, e.is_default, e.status, e.status_detail, e.created_at, p.ref AS project_ref
         FROM hse_platform.environments e JOIN hse_platform.projects p ON p.id = e.project_id WHERE p.ref = $1`,
      [target],
    );
    return rows;
  };
  const isProject = async (ref: string) => !!(await controlPool.query('SELECT 1 FROM hse_platform.projects WHERE ref = $1', [ref])).rowCount;
  /** Archiving only production would leave dev / staging without where to promote: archive the project instead. */
  const pick = async (ref: string, whole: boolean) => {
    const list = whole ? await envsOf(ref) : [await envRow(ref)].filter((x): x is EnvRow => !!x);
    if (!list.length) throw notFound(whole ? 'Project not found' : 'Environment not found');
    if (list.some((e) => e.is_default)) throw bad('The first project\'s production is this install itself: it can\'t be archived or deleted');
    if (!whole && list[0]!.kind === 'production' && (await envsOf(list[0]!.project_ref)).length > 1)
      throw bad('Production is where dev and staging promote to: archive the whole project instead');
    return list;
  };

  /** Marks them archived and tells the services: no API, no jobs. */
  const switchOff = async (list: EnvRow[]) => {
    await controlPool.query(
      `UPDATE hse_platform.environments SET status = 'archived', archived_at = now(), status_detail = NULL WHERE id = ANY($1)`,
      [list.map((e) => e.id)],
    );
    await writeEnvIndex();
    await projects.refresh();
  };

  for (const [path, whole] of [
    ['/api/projects/:ref', true],
    ['/api/environments/:ref', false],
  ] as const) {
    app.post(`${path}/archive`, async (req) => {
      const ref = (req.params as { ref: string }).ref;
      return serial(async () => {
        const list = await pick(ref, whole);
        if (list.some((e) => e.status === 'creating')) throw bad('Still being set up: wait until it is ready (or failed)');
        const body = (req.body ?? {}) as { deleteAfterDays?: unknown };
        const days = deleteDays(body.deleteAfterDays);
        await switchOff(list.filter((e) => e.status !== 'archived'));
        // the delete date, when given, applies to all of them (also those archived before);
        // archiving without one keeps a date set earlier
        if ('deleteAfterDays' in body) await controlPool.query(
          `UPDATE hse_platform.environments SET delete_at = CASE WHEN $2::int IS NULL THEN NULL ELSE now() + make_interval(days => $2::int) END WHERE id = ANY($1)`,
          [list.map((e) => e.id), days],
        );
        await logActivity(req, whole ? 'project_archived' : 'environment_archived', ref);
        return { ok: true, archived: list.map((e) => e.ref) };
      });
    });

    // When an archived one is deleted by itself: in N days from now, or never (null).
    app.put(`${path}/schedule`, async (req) => {
      const ref = (req.params as { ref: string }).ref;
      const days = deleteDays((req.body as { deleteAfterDays?: unknown } | undefined)?.deleteAfterDays);
      return serial(async () => {
        const list = await pick(ref, whole);
        if (list.some((e) => e.status !== 'archived')) throw bad('Only archived ones can be scheduled for deleting');
        await controlPool.query(
          `UPDATE hse_platform.environments SET delete_at = CASE WHEN $2::int IS NULL THEN NULL ELSE now() + make_interval(days => $2::int) END WHERE id = ANY($1)`,
          [list.map((e) => e.id), days],
        );
        await logActivity(req, days === null ? 'delete_unscheduled' : 'delete_scheduled', days === null ? ref : `${ref} in ${days} days`);
        return { ok: true };
      });
    });

    app.post(`${path}/restore`, async (req) => {
      const ref = (req.params as { ref: string }).ref;
      return serial(async () => {
        const list = (await pick(ref, whole)).filter((e) => e.status === 'archived');
        if (!list.length) throw bad('Nothing archived here');
        await refuseHalfImported(list);
        for (const e of list) {
          await controlPool.query(`UPDATE hse_platform.environments SET status = 'creating', archived_at = NULL, delete_at = NULL WHERE id = $1`, [e.id]);
          await provision({ ...e, status: 'creating' });
        }
        await logActivity(req, whole ? 'project_restored' : 'environment_restored', ref);
        return { ok: true, restored: list.map((e) => e.ref) };
      });
    });

    app.delete(path, async (req) => {
      const ref = (req.params as { ref: string }).ref;
      const { confirm, active } = (req.body ?? {}) as { confirm?: unknown; active?: unknown };
      if (confirm !== ref) throw bad(`Type "${ref}" to confirm`);
      if (whole && !(await isProject(ref))) throw notFound('Project not found');
      return serial(async () => {
        const list = await pick(ref, whole);
        if (list.some((e) => e.status === 'creating')) throw bad('Still being set up: wait until it is ready (or failed)');
        const on = list.filter((e) => e.status === 'ready');
        if (on.length) {
          if (active !== true) throw bad('Archive it first (it is kept for a while before deleting)');
          // switched off first, so nothing new is written after the last backup
          await switchOff(on);
        }
        const done = await deleteEnvironments(list, req.admin?.email ?? null);
        await logActivity(req, whole ? 'project_deleted' : 'environment_deleted', ref);
        return { ok: true, deleted: done };
      });
    });
  }

  // ------------------------------------------------------------ export / import (docs/TECHNICAL.md)
  app.post('/api/environments/:ref/export', async (req) => {
    const ref = (req.params as { ref: string }).ref;
    const password = checkPassword((req.body as { password?: unknown } | undefined)?.password);
    const row = await envRow(ref);
    if (!row) throw notFound('Environment not found');
    if (row.is_default) throw bad("The first project is the install itself: back it up with scripts/backup.sh (it can't be exported yet)");
    if (row.status === 'archived') throw bad('Restore it first (its files are only reachable while it runs), then export');
    if (row.status !== 'ready') throw bad('Only a ready environment can be exported');
    const env = await projects.resolve(ref);
    if (!env) throw notFound('Environment not found');
    const name = (await controlPool.query<{ name: string }>('SELECT name FROM hse_platform.projects WHERE ref = $1', [row.project_ref])).rows[0]?.name ?? ref;
    const r = await exportEnvironment({ ...env, projectRef: row.project_ref, kind: row.kind, name }, password);
    await logActivity(req, 'environment_exported', `${ref} (${r.files} files)`);
    return { ok: true, ...r };
  });

  app.get('/api/exports/:file', async (req, reply) => {
    const file = (req.params as { file: string }).file;
    if (!EXPORT_FILE_RE.test(file)) throw notFound('Export not found');
    const path = join(EXPORT_DIR, file);
    const st = await stat(path).catch(() => null);
    if (!st) throw notFound('Export not found (they are kept for a day)');
    await logActivity(req, 'export_downloaded', file);
    reply.header('Content-Type', 'application/octet-stream').header('Content-Disposition', `attachment; filename="${file}"`).header('Content-Length', st.size);
    return reply.send(createReadStream(path));
  });

  // The upload arrives as a stream (it can be big): saved to disk, never held in memory.
  app.addContentTypeParser('application/x-hse-export', (_req, payload, done) => done(null, payload));
  app.post('/api/projects/import', async (req) => {
    const q = (req.query ?? {}) as { name?: string; ref?: string };
    let password: string;
    try {
      password = checkPassword(decodeURIComponent(String(req.headers['x-hse-export-password'] ?? '')));
    } catch (e) {
      throw e instanceof ApiError ? e : bad('Password: at least 10 characters');
    }
    const name = cleanName(q.name);
    if (!name) throw bad('Give the project a name');
    const ref = typeof q.ref === 'string' && q.ref ? q.ref : slug(name);
    if (!ref || !REF_RE.test(ref) || ref.length > 30) throw bad('Address name: lowercase letters, digits and dashes (max 30), e.g. "my-shop"');
    const taken = async () =>
      (await controlPool.query('SELECT 1 FROM hse_platform.projects WHERE ref = $1 UNION ALL SELECT 1 FROM hse_platform.environments WHERE ref = $1 OR db_name = $2', [ref, dbNameOf(ref)])).rowCount;
    if (await taken()) throw bad(`The address "${ref}" is already used`);
    if (!req.body || typeof (req.body as NodeJS.ReadableStream).pipe !== 'function') throw bad('Send the export file');

    const u = await openUpload(req.body as NodeJS.ReadableStream, password, 50 * 1024 ** 3);
    try {
      return await serial(async () => {
        if (await taken()) throw bad(`The address "${ref}" is already used`);
        const { rows } = await controlPool.query<{ id: string }>('INSERT INTO hse_platform.projects (ref, name) VALUES ($1, $2) RETURNING id', [ref, name]);
        await controlPool.query(
          `INSERT INTO hse_platform.environments (project_id, kind, ref, db_name, status, status_detail) VALUES ($1, 'production', $2, $3, 'creating', 'restoring the export')`,
          [rows[0]!.id, ref, dbNameOf(ref)],
        );
        const row = (await envRow(ref))!;
        const target = { id: row.id, ref, isDefault: false, createdAt: row.created_at, keyVersion: 0 };
        try {
          await controlPool.query(`CREATE DATABASE ${ident(row.db_name)} TEMPLATE template0`);
          await restoreDatabase(row.db_name, target, u);
        } catch (e) {
          await controlPool
            .query(`UPDATE hse_platform.environments SET status = 'failed', status_detail = $2 WHERE id = $1`, [row.id, String((e as Error).message).slice(0, 1900)])
            .catch(() => {});
          throw new ApiError(500, `Could not import: ${(e as Error).message}`);
        }
        await provision(row); // upgrades it, sets up the services, publishes its functions
        const files = await restoreFiles(target, u);
        // the project is in place by now: links that can't be switched are reported, not a failed import
        const links = await restoreFileLinks(row.db_name, target, u).catch((e: Error) => ({ changed: [], failed: [{ column: 'all tables', error: e.message }] }));
        const switched = links.changed.reduce((n, x) => n + x.rows, 0);
        await logActivity(req, 'project_imported', `${ref} from ${u.manifest.source.ref} (${files} files, file links switched in ${switched} places)`);
        return { ok: true, ref, files, links: switched, linksFailed: links.failed, from: u.manifest.source };
      });
    } finally {
      await rm(u.dir, { recursive: true, force: true });
    }
  });

  // A new project copied from a Supabase project (supabase-import.ts). It runs in the background;
  // the page asks for its progress. Cut off by a restart: failInterrupted marks it as failed.
  // When it is over, its report is kept with the environment (import_report).
  interface Job { state: 'running' | 'done' | 'failed'; step: string; warnings: string[]; error?: string; result?: Result; at?: string }
  const jobs = new Map<string, Job>();
  const available = async () => new Set((await controlPool.query<{ name: string }>('SELECT name FROM pg_available_extensions')).rows.map((r) => r.name));

  app.post('/api/projects/supabase/check', async (req) => {
    const src = parseSource((req.body ?? {}) as SourceInput);
    try {
      return await inspect(src, await available());
    } catch (e) {
      throw e instanceof ApiError ? e : bad(clean(e, src));
    }
  });

  app.get('/api/projects/supabase/import/:ref', async (req) => {
    const ref = (req.params as { ref: string }).ref;
    const job = jobs.get(ref);
    if (job?.state === 'running') return job;
    const { rows } = await controlPool.query<{ r: Job | null }>('SELECT import_report AS r FROM hse_platform.environments WHERE ref = $1', [ref]);
    if (rows[0]?.r && rows[0].r.state !== 'running') return rows[0].r;
    if (!job) throw notFound('No import is running for this project (the dashboard may have restarted)');
    return job;
  });

  app.post('/api/projects/supabase/import', async (req) => {
    const b = (req.body ?? {}) as SourceInput & { name?: string; ref?: string };
    const src = parseSource(b);
    const name = cleanName(b.name);
    if (!name) throw bad('Give the project a name');
    const ref = typeof b.ref === 'string' && b.ref ? b.ref : slug(name);
    if (!ref || !REF_RE.test(ref) || ref.length > 30) throw bad('Address name: lowercase letters, digits and dashes (max 30), e.g. "my-shop"');
    const taken = async () =>
      (await controlPool.query('SELECT 1 FROM hse_platform.projects WHERE ref = $1 UNION ALL SELECT 1 FROM hse_platform.environments WHERE ref = $1 OR db_name = $2', [ref, dbNameOf(ref)])).rowCount;
    // one at a time: the place is taken before anything is awaited
    if ([...jobs.values()].some((j) => j.state === 'running')) throw bad('Another import is running: wait for it to finish');
    const job: Job = { state: 'running', step: 'creating the project', warnings: [] };
    const before = jobs.get(ref);
    jobs.set(ref, job);
    try {
      if (await taken()) throw bad(`The address "${ref}" is already used`);
      await inspect(src, await available()); // a wrong address or key stops here, before anything is created
    } catch (e) {
      if (before) jobs.set(ref, before);
      else jobs.delete(ref);
      throw e instanceof ApiError ? e : bad(clean(e, src));
    }
    await logActivity(req, 'project_import_started', `${ref} from Supabase (${src.host})`);

    // Only creating the project and finishing it wait for other creations: the copy itself can take
    // hours (files) and works on the new database alone.
    let projectId = '';
    let copied = false;
    const report = (state: Job['state'], error?: string) => ({ state, step: '', warnings: job.warnings, result: job.result, error, at: new Date().toISOString() });
    const keep = (state: Job['state'], error?: string) =>
      controlPool
        .query(`UPDATE hse_platform.environments SET import_report = $2 WHERE project_id = $1 AND kind = 'production'`, [projectId, JSON.stringify(report(state, error))])
        .catch((e: Error) => app.log.warn(`import report of ${ref} not saved: ${e.message}`));
    void (async () => {
      const row = await serial(async () => {
        if (await taken()) throw new Error(`The address "${ref}" is already used`);
        const { rows } = await controlPool.query<{ id: string }>('INSERT INTO hse_platform.projects (ref, name) VALUES ($1, $2) RETURNING id', [ref, name]);
        projectId = rows[0]!.id;
        return addEnvironment(projectId, ref, 'production', report('running'));
      });
      // one after another, so a late progress note never replaces the final status
      let saving: Promise<unknown> = Promise.resolve();
      const set = (status: string, detail: string) =>
        (saving = saving
          .then(() => controlPool.query('UPDATE hse_platform.environments SET status = $2, status_detail = $3 WHERE id = $1', [row.id, status, detail]))
          .catch((e: Error) => app.log.warn(`status of ${ref} not saved: ${e.message}`)));
      let saved = 0;
      const step = (s: string) => {
        job.step = s;
        if (Date.now() - saved < 1000 && s.startsWith('copying files')) return; // the list shows it; no write per file
        saved = Date.now();
        void set('creating', `importing: ${s}`);
      };
      const warn = (s: string) => {
        if (job.warnings.length < 200) job.warnings.push(clean(s, src));
      };
      try {
        step('reading the source');
        const target = { id: row.id, ref, isDefault: false, createdAt: row.created_at, keyVersion: 0 };
        job.result = await importInto(src, row.db_name, target, step, warn);
      } catch (e) {
        await set('failed', `Import failed: ${clean(e, src)}`.slice(0, 1900));
        await projects.refresh();
        throw e;
      }
      copied = true;
      await keep('done');
      step('finishing');
      await saving;
      await serial(() => provision(row)); // picks up what was imported and marks it ready (or failed: Retry finishes it)
    })().then(
      () => {
        job.state = 'done';
      },
      async (e) => {
        job.error = clean(e, src);
        if (projectId && !copied) await keep('failed', job.error);
        job.state = 'failed';
        app.log.warn(`Supabase import of ${ref} failed: ${job.error}`);
      },
    );
    return { ok: true, ref };
  });

  // New keys for one environment (docs/TECHNICAL.md, "Keys"): its key version goes up, so its
  // token secret changes. Old anon / service keys and signed-in users' tokens are refused within
  // ~15 s (users stay signed in: their app gets a new token with its refresh token).
  app.post('/api/environments/:ref/reset-keys', async (req) => {
    const ref = (req.params as { ref: string }).ref;
    if ((req.body as { confirm?: unknown } | undefined)?.confirm !== ref) throw bad(`Type "${ref}" to confirm`);
    return serial(async () => {
      const row = await envRow(ref);
      if (!row) throw notFound('Environment not found');
      if (row.is_default)
        throw bad("The first project's keys come from the server's settings file (.env): change JWT_SECRET and the keys there (scripts/generate-secrets.sh).");
      if (row.status !== 'ready') throw bad('Only a ready environment can get new keys');
      await controlPool.query('UPDATE hse_platform.environments SET key_version = key_version + 1, keys_reset_at = now() WHERE id = $1', [row.id]);
      await projects.refresh();
      const env = await projects.resolve(ref);
      if (env)
        await projects.run(env, () =>
          projects.pool
            .query('UPDATE messaging.settings SET service_key_sha256 = $1', [createHash('sha256').update(envApiKey(config.jwtSecret, env, 'service_role')).digest('hex')])
            .catch(() => {}),
        );
      await writeEnvIndex();
      await logActivity(req, 'keys_reset', ref);
      return { ok: true };
    });
  });

  // A creation that failed half-way: every step is safe to repeat.
  app.post('/api/environments/:ref/retry', async (req) => {
    const ref = (req.params as { ref: string }).ref;
    return serial(async () => {
      const row = await envRow(ref);
      if (!row || row.is_default) throw notFound('Environment not found');
      if (row.status === 'ready') return { ok: true, ref };
      if (row.status === 'archived') throw bad('It is archived: restore it instead');
      await refuseHalfImported([row]);
      await controlPool.query(`UPDATE hse_platform.environments SET status = 'creating' WHERE id = $1`, [row.id]);
      await provision({ ...row, status: 'creating' });
      await logActivity(req, 'environment_retried', ref);
      return { ok: true, ref };
    });
  });
}
