// HSE REST — /rest/v1 for every project environment (docs/TECHNICAL.md).
//
// PostgREST serves one database, so this runs the official PostgREST once per environment
// (only on 127.0.0.1 inside this container) and forwards each request to the right one, chosen
// by the X-HSE-Project header the gateway sets. Each PostgREST uses its environment's own token
// secret: a key or token of one environment is refused by every other one.
// Tokens: HS256 with that secret (API keys, older tokens) and ES256 with the keys Auth publishes
// (/.well-known/jwks.json). Both are in one key file per environment; it is checked every 15 s and
// PostgREST reloads it without a restart (SIGUSR2).
import { spawn, type ChildProcess } from 'node:child_process';
import http from 'node:http';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { signingKidPrefix } from './envkeys.js';
import { createProjects, PROJECT_HEADER, type Env } from './projects.js';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

const DATABASE_URL = required('DATABASE_URL'); // authenticator @ the install's own database
const JWT_SECRET = required('JWT_SECRET');
const POSTGREST = process.env.POSTGREST_BIN ?? '/usr/local/bin/postgrest';
const PORT = Number(process.env.PORT ?? 3000);
const ADMIN_PORT = Number(process.env.ADMIN_PORT ?? 3001);
const FIRST_CHILD_PORT = 3100;
// Connections per environment: the first project keeps PostgREST's usual 10; others start smaller.
const POOL_DEFAULT = process.env.REST_DB_POOL ?? '10';
const POOL_OTHER = process.env.REST_DB_POOL_PER_ENV ?? '4';

// Settings every PostgREST gets (the same as before projects existed).
const COMMON: Record<string, string> = {
  PGRST_DB_SCHEMAS: process.env.PGRST_DB_SCHEMAS ?? 'public',
  PGRST_DB_EXTRA_SEARCH_PATH: process.env.PGRST_DB_EXTRA_SEARCH_PATH ?? 'public, extensions',
  PGRST_DB_ANON_ROLE: 'anon',
  PGRST_DB_MAX_ROWS: process.env.PGRST_DB_MAX_ROWS ?? '1000',
  PGRST_OPENAPI_MODE: 'disabled',
  PGRST_DB_PRE_REQUEST: 'auth.check_request', // rejects logged-out / banned sessions
  PGRST_LOG_LEVEL: process.env.PGRST_LOG_LEVEL ?? 'warn',
  PGRST_SERVER_HOST: '127.0.0.1',
};

const GATEWAY = (process.env.GATEWAY_INTERNAL_URL ?? 'http://gateway:8080').replace(/\/$/, '');
const KEYS_DIR = '/tmp/hse-jwks';
mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
const keysFile = (env: Env) => `${KEYS_DIR}/${env.id}.json`;
/** Writes the environment's key file (its secret + the published ES256 keys); returns what it holds. */
function writeKeys(env: Env, published: { kid?: unknown }[]): string {
  const oct = { kty: 'oct', alg: 'HS256', k: Buffer.from(env.jwtSecret, 'utf8').toString('base64url') };
  // only this environment's keys of the current key version ("New keys…" drops the older ones)
  const current = published.filter((k) => typeof k.kid === 'string' && k.kid.startsWith(signingKidPrefix(env)));
  const text = JSON.stringify({ keys: [oct, ...current] });
  let old = '';
  try {
    old = readFileSync(keysFile(env), 'utf8');
  } catch {
    /* first time */
  }
  if (old !== text) writeFileSync(keysFile(env), text, { mode: 0o600 });
  return text;
}
/** Asks Auth (through the gateway) for the environment's published keys; reloads PostgREST when they changed. */
async function refreshKeys(c: Child): Promise<void> {
  try {
    const r = await fetch(`${GATEWAY}${c.env.path}/auth/v1/.well-known/jwks.json`, { signal: AbortSignal.timeout(5_000) });
    if (!r.ok) return;
    const j = (await r.json()) as { keys?: { kty?: string; alg?: string; kid?: unknown }[] };
    const keys = (j.keys ?? []).filter((k) => k?.kty === 'EC' && k.alg === 'ES256' && typeof k.kid === 'string');
    if (children.get(c.env.id) !== c) return; // replaced meanwhile (new keys): the new one owns the file
    const text = writeKeys(c.env, keys);
    // PostgREST reads the file again on SIGUSR2 (only once it is up: before that the signal would stop it)
    if (text !== c.loaded && c.proc && (await probe(c.port + 1, '/ready')) === 200) {
      c.proc.kill('SIGUSR2');
      c.loaded = text;
      log(`[${c.env.ref}] signing keys reloaded (${keys.length})`);
    }
  } catch {
    /* gateway or auth not up yet: next round */
  }
}

const projects = createProjects({ databaseUrl: DATABASE_URL, masterSecret: JWT_SECRET, pool: { max: 2, idleTimeoutMillis: 30_000 } });

const log = (msg: string) => console.log(JSON.stringify({ time: Date.now(), msg }));

interface Child {
  env: Env;
  port: number;
  proc: ChildProcess | null;
  ready: boolean;
  stopping: boolean;
  restarts: number;
  agent: http.Agent;
  loaded?: string; // the key file as this PostgREST last read it
}
const children = new Map<string, Child>(); // by environment id
const usedPorts = new Set<number>();

function freePort(): number {
  for (let p = FIRST_CHILD_PORT; p < FIRST_CHILD_PORT + 2000; p += 2) if (!usedPorts.has(p)) return p;
  throw new Error('no free port');
}

function dbUri(env: Env): string {
  const u = new URL(DATABASE_URL);
  u.pathname = `/${encodeURIComponent(env.dbName)}`;
  return u.toString();
}

function start(c: Child) {
  c.ready = false;
  // the key file must exist before PostgREST starts: keep the published keys already in it
  let kept: { kid?: unknown }[] = [];
  try {
    const j = JSON.parse(readFileSync(keysFile(c.env), 'utf8')) as { keys: { kty?: string; kid?: unknown }[] };
    kept = j.keys.filter((k) => k.kty === 'EC');
  } catch {
    /* none yet */
  }
  c.loaded = writeKeys(c.env, kept);
  void refreshKeys(c);
  const proc = spawn(POSTGREST, [], {
    env: {
      ...COMMON,
      PGRST_DB_URI: dbUri(c.env),
      PGRST_JWT_SECRET: `@${keysFile(c.env)}`,
      PGRST_DB_POOL: c.env.isDefault ? POOL_DEFAULT : POOL_OTHER,
      PGRST_SERVER_PORT: String(c.port),
      PGRST_ADMIN_SERVER_PORT: String(c.port + 1),
      // Haskell runtime threads: by default one per CPU core for every PostgREST, which hits the
      // container's process limit after ~10 environments. Two are plenty for the extra ones.
      ...(c.env.isDefault ? {} : { GHCRTS: '-N2' }),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  c.proc = proc;
  const out = (b: Buffer) => {
    for (const line of b.toString().split('\n')) if (line.trim()) log(`[${c.env.ref}] ${line.trim()}`);
  };
  proc.stdout?.on('data', out);
  proc.stderr?.on('data', out);
  proc.on('exit', (code) => {
    c.proc = null;
    c.ready = false;
    if (c.stopping) return void usedPorts.delete(c.port); // its ports are free only now
    c.restarts++;
    const wait = Math.min(30_000, 500 * 2 ** Math.min(c.restarts, 6));
    log(`PostgREST for ${c.env.ref} stopped (code ${code}); restarting in ${wait} ms`);
    setTimeout(() => !c.stopping && start(c), wait).unref();
  });
}

function stop(c: Child) {
  c.stopping = true;
  c.proc?.kill('SIGTERM');
  c.agent.destroy();
  // a replacement gets other ports: until it has exited, this one could still answer with its old keys
  if (!c.proc) usedPorts.delete(c.port);
  children.delete(c.env.id);
}

/** One PostgREST per environment: start new ones, stop removed ones. */
async function sync() {
  const envs = await projects.all();
  const ids = new Set(envs.map((e) => e.id));
  for (const c of [...children.values()]) {
    const now = envs.find((e) => e.id === c.env.id);
    // removed, or its database / secret changed: replace it
    if (!ids.has(c.env.id) || (now && (now.dbName !== c.env.dbName || now.jwtSecret !== c.env.jwtSecret))) {
      log(`stopping PostgREST for ${c.env.ref}`);
      stop(c);
    }
  }
  for (const env of envs) {
    const known = children.get(env.id);
    if (known) {
      known.env = env;
      continue;
    }
    const port = freePort();
    usedPorts.add(port);
    const c: Child = { env, port, proc: null, ready: false, stopping: false, restarts: 0, agent: new http.Agent({ keepAlive: true, maxSockets: 64 }) };
    children.set(env.id, c);
    log(`starting PostgREST for ${env.ref}`);
    start(c);
  }
}

function probe(port: number, path: string): Promise<number> {
  return new Promise((resolve) => {
    const r = http.get({ host: '127.0.0.1', port, path, timeout: 1500 }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    r.on('error', () => resolve(0));
    r.on('timeout', () => {
      r.destroy();
      resolve(0);
    });
  });
}

/** Waits (up to 15 s) until the environment's PostgREST has loaded its schema. */
async function whenReady(c: Child): Promise<boolean> {
  const until = Date.now() + 15_000;
  while (!c.ready && Date.now() < until && !c.stopping) {
    if (c.proc && (await probe(c.port + 1, '/ready')) === 200) {
      c.ready = true;
      c.restarts = 0;
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return c.ready;
}

const json = (res: http.ServerResponse, status: number, code: string, message: string) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ code, details: null, hint: null, message }));
};

const server = http.createServer(async (req, res) => {
  try {
    const env = await projects.resolve(req.headers[PROJECT_HEADER]);
    if (!env) return json(res, 404, 'HSE404', 'Project not found');
    let c = children.get(env.id);
    if (!c) {
      await projects.refresh(); // e.g. it just became ready: don't trust a list cached a moment ago
      await sync();
      c = children.get(env.id);
    }
    if (!c || !(await whenReady(c))) return json(res, 503, 'HSE503', 'Service temporarily unavailable');
    const headers = { ...req.headers };
    delete headers[PROJECT_HEADER];
    const up = http.request(
      { host: '127.0.0.1', port: c.port, method: req.method, path: req.url, headers, agent: c.agent },
      (ur) => {
        res.writeHead(ur.statusCode ?? 502, ur.rawHeaders);
        ur.pipe(res);
      },
    );
    up.on('error', (e) => {
      log(`forwarding to ${env.ref} failed: ${e.message}`);
      json(res, 503, 'HSE503', 'Service temporarily unavailable');
    });
    req.pipe(up);
  } catch (e) {
    log(`request failed: ${(e as Error).message}`);
    json(res, 503, 'HSE503', 'Service temporarily unavailable');
  }
});
server.keepAliveTimeout = 65_000;

// Health (private network only): ready when the first project's PostgREST is.
const admin = http.createServer(async (req, res) => {
  if (req.url === '/live') return res.writeHead(200).end();
  if (req.url === '/ready') {
    const def = [...children.values()].find((c) => c.env.isDefault);
    const ok = def ? (await probe(def.port + 1, '/ready')) === 200 : false;
    return res.writeHead(ok ? 200 : 503).end();
  }
  res.writeHead(404).end();
});

async function main() {
  for (;;) {
    try {
      await sync();
      break;
    } catch (e) {
      log(`waiting for the database: ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  setInterval(() => void sync().catch((e) => log(`sync failed: ${(e as Error).message}`)), 5_000).unref();
  setInterval(() => children.forEach((c) => void refreshKeys(c)), 15_000).unref(); // new / rotated signing keys
  server.listen(PORT, '0.0.0.0', () => log(`HSE REST listening on ${PORT}`));
  admin.listen(ADMIN_PORT, '0.0.0.0');
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    for (const c of [...children.values()]) stop(c);
    server.close();
    admin.close();
    void projects.end().finally(() => process.exit(0));
  });
}

main().catch((e) => {
  console.error('HSE REST failed to start:', e);
  process.exit(1);
});
