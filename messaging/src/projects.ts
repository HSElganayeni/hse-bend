// HSE - BEnd — which project environment a request belongs to (docs/TECHNICAL.md). Shared file:
// every service that uses the database has an identical copy in src/ (scripts/sync-shared.sh).
//
// The gateway turns /p/<ref>/… into the X-HSE-Project header (and removes any header a client
// sent). A service resolves that ref to an environment, then runs the request inside it: the
// exported `pool` always talks to the current environment's database. No environment = no query:
// code that runs outside a request (timers, workers) must pick one with run() / forEach().
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { envDataSecret, envJwtSecret, envPath, REF_RE, type EnvKeyInput } from './envkeys.js';

export interface Env extends EnvKeyInput {
  kind: 'dev' | 'staging' | 'production';
  projectRef: string;
  dbName: string;
  /** connection string of its database (the service's own login) */
  dbUrl: string;
  /** token-signing secret of this environment ('' when the service has no JWT_SECRET) */
  jwtSecret: string;
  /** secret for encrypting what this environment stores (doesn't change when keys are reset) */
  dataSecret: string;
  /** raised by "Reset keys" */
  keyVersion: number;
  /** '' (API root) or '/p/<ref>' */
  path: string;
  /** 'creating': being set up — requests reach it, background work waits until it is 'ready' */
  status: 'creating' | 'ready';
  pool: pg.Pool;
}

export interface ProjectsOptions {
  /** the install's own database: the first (default) environment, and where the project list lives */
  databaseUrl: string;
  masterSecret?: string;
  pool?: pg.PoolConfig;
  /** runs once per environment before it is first used (e.g. the service's own migrations) */
  prepare?: (env: Env) => Promise<void>;
  log?: (msg: string) => void;
}

interface Row {
  id: string;
  ref: string;
  project_ref: string;
  kind: Env['kind'];
  db_name: string;
  is_default: boolean;
  created_at: Date;
  status?: 'creating' | 'ready';
  key_version?: number;
}

export const PROJECT_HEADER = 'x-hse-project';

export function createProjects(opts: ProjectsOptions) {
  const log = opts.log ?? ((m: string) => console.log(m));
  const als = new AsyncLocalStorage<Env>();
  const master = opts.masterSecret ?? '';
  const makePool = (url: string) => {
    const p = new pg.Pool({ ...opts.pool, connectionString: url });
    p.on('error', (e) => log(`database pool error: ${e.message}`));
    return p;
  };
  const defaultPool = makePool(opts.databaseUrl);
  const urlFor = (dbName: string) => {
    const u = new URL(opts.databaseUrl);
    u.pathname = `/${encodeURIComponent(dbName)}`;
    return u.toString();
  };

  const build = (r: Row, pool: pg.Pool): Env => {
    const dbUrl = r.is_default ? opts.databaseUrl : urlFor(r.db_name);
    const base = { id: r.id, ref: r.ref, isDefault: r.is_default, createdAt: r.created_at, keyVersion: r.key_version ?? 0 };
    return {
      ...base,
      kind: r.kind,
      projectRef: r.project_ref,
      dbName: r.db_name,
      dbUrl,
      jwtSecret: master ? envJwtSecret(master, base) : '',
      dataSecret: master ? envDataSecret(master, base) : '',
      path: envPath(base),
      status: r.status ?? 'ready',
      pool,
    };
  };

  // Before the project list exists (an install that hasn't run 012/013 yet): only the default.
  const fallbackDefault = (): Env =>
    build(
      {
        id: 'default',
        ref: 'default',
        project_ref: 'default',
        kind: 'production',
        db_name: decodeURIComponent(new URL(opts.databaseUrl).pathname.slice(1)),
        is_default: true,
        created_at: new Date(0),
      },
      defaultPool,
    );

  let byRef = new Map<string, Env>();
  let def: Env = fallbackDefault();
  let loadedAt = 0;
  let loading: Promise<void> | null = null;
  let toldNotReadable = false;
  const prepared = new Map<string, Promise<void>>();

  async function load(): Promise<void> {
    let rows: Row[];
    try {
      const cols = 'id, ref, project_ref, kind, db_name, is_default, created_at, status';
      rows = (
        await defaultPool
          .query<Row>(`SELECT ${cols}, key_version FROM hse_platform.environment_registry`)
          // (before migration 018 there are no key versions yet: none was ever reset)
          .catch((e) => {
            if ((e as { code?: string }).code !== '42703') throw e;
            return defaultPool.query<Row>(`SELECT ${cols} FROM hse_platform.environment_registry`);
          })
      ).rows;
    } catch (e) {
      // Not upgraded yet: the db-migrate step runs after the services start. 42501 = an install from
      // before projects existed (hse_platform there, but not yet opened to the services by 013).
      const code = (e as { code?: string }).code;
      if (code !== '42P01' && code !== '42703' && code !== '42501') throw e;
      if (code === '42501' && !toldNotReadable) {
        toldNotReadable = true;
        log('project list not readable yet (database upgrade pending): serving the first project only');
      }
      rows = [];
    }
    const next = new Map<string, Env>();
    let nextDef: Env | null = null;
    const oldById = new Map([...byRef.values()].map((e) => [e.id, e]));
    for (const r of rows) {
      const old = oldById.get(r.id);
      const pool = r.is_default ? defaultPool : old && old.dbName === r.db_name ? old.pool : makePool(urlFor(r.db_name));
      const env = build(r, pool);
      next.set(env.ref, env);
      if (env.isDefault) nextDef = env;
    }
    // Environments that were removed: close their connections.
    for (const old of oldById.values()) {
      const now = [...next.values()].find((e) => e.id === old.id);
      if (!now && !old.isDefault) {
        prepared.delete(old.id);
        old.pool.end().catch(() => {});
      }
    }
    byRef = next;
    def = nextDef ?? fallbackDefault();
    loadedAt = Date.now();
  }

  function refresh(minAgeMs = 2_000): Promise<void> {
    if (Date.now() - loadedAt < minAgeMs) return Promise.resolve();
    loading ??= load().finally(() => {
      loading = null;
    });
    return loading;
  }

  function ensurePrepared(env: Env): Promise<void> {
    if (!opts.prepare) return Promise.resolve();
    let p = prepared.get(env.id);
    if (!p) {
      p = als.run(env, () => opts.prepare!(env));
      prepared.set(env.id, p);
      p.catch((e) => {
        prepared.delete(env.id); // try again next time
        log(`preparing environment ${env.ref} failed: ${(e as Error).message}`);
      });
    }
    return p;
  }

  /** The environment for a ref ('' / missing = the default one), ready to use; null if unknown. */
  async function resolve(ref: string | string[] | undefined): Promise<Env | null> {
    const r = Array.isArray(ref) ? ref[0] : ref;
    let env: Env | undefined;
    if (!r) {
      await refresh(30_000);
      env = def;
    } else {
      if (!REF_RE.test(r)) return null;
      await refresh(30_000);
      env = byRef.get(r);
      if (!env) {
        await refresh(); // maybe just created
        env = byRef.get(r);
      }
    }
    if (!env) return null;
    await ensurePrepared(env);
    return env;
  }

  function current(): Env {
    const env = als.getStore();
    if (!env) throw new Error('No project environment selected (internal error)');
    return env;
  }

  /** All ready environments (the default first). */
  async function all(): Promise<Env[]> {
    await refresh();
    const list = [...byRef.values()].filter((e) => e.status === 'ready' || e.isDefault);
    if (!list.some((e) => e.isDefault)) list.unshift(def);
    return list.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  }

  /** Runs fn once per environment, inside it; one failing environment doesn't stop the others. */
  async function forEach(fn: (env: Env) => Promise<void>, what = 'task'): Promise<void> {
    for (const env of await all()) {
      try {
        await ensurePrepared(env);
        await als.run(env, () => fn(env));
      } catch (e) {
        log(`${what} failed in environment ${env.ref}: ${(e as Error).message}`);
      }
    }
  }

  // The current environment's pool, used exactly like a pg.Pool.
  const pool = new Proxy({} as pg.Pool, {
    get(_t, prop) {
      const p = current().pool as unknown as Record<string | symbol, unknown>;
      const v = p[prop];
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(p) : v;
    },
  });

  const timer = setInterval(() => void refresh(10_000).catch(() => {}), 15_000);
  timer.unref();

  return {
    pool,
    defaultPool,
    resolve,
    current,
    /** the current environment, or undefined outside one */
    maybe: () => als.getStore(),
    run: <T>(env: Env, fn: () => T): T => als.run(env, fn),
    enter: (env: Env) => als.enterWith(env),
    all,
    forEach,
    prepare: ensurePrepared,
    refresh: () => refresh(0),
    defaultEnv: () => def,
    async end() {
      clearInterval(timer);
      await Promise.all([...new Set([defaultPool, ...[...byRef.values()].map((e) => e.pool)])].map((p) => p.end().catch(() => {})));
    },
  };
}

export type Projects = ReturnType<typeof createProjects>;
