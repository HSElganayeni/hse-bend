// Runs requests in per-function processes. Each process handles one request at a time and
// is reused while warm; it is replaced on a new version, killed on timeout, and stopped
// after being idle. Limits: processes per function, processes in total, queue length.
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { writeLog } from './logs.js';
import type { FnEnv } from './envs.js';
import type { FunctionDef } from './registry.js';

export interface FnRequest {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body: Buffer | null;
}
export interface FnResponse {
  status: number;
  headers: Array<[string, string]>;
  body: Buffer;
}

export class FnError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

interface Pending {
  id: string;
  resolve: (r: FnResponse) => void;
  reject: (e: FnError) => void;
  timer: NodeJS.Timeout;
}

class Worker {
  proc: ChildProcess;
  ready: Promise<void>;
  busy: Pending | null = null;
  claimed = false; // handed to a request (set before it starts running)
  lastUsed = Date.now();
  retired = false;
  dead = false;

  constructor(public def: FunctionDef) {
    const env: Record<string, string> = {
      ...def.secrets,
      // its own project environment (docs/TECHNICAL.md): address and keys
      SUPABASE_URL: `${config.gatewayUrl}${def.env.path}`,
      SUPABASE_PUBLIC_URL: `${config.publicUrl}${def.env.path}`,
      SUPABASE_ANON_KEY: def.env.anonKey,
      // the same keys under Supabase's newer names
      SUPABASE_PUBLISHABLE_KEY: def.env.anonKey,
      SUPABASE_PUBLISHABLE_KEYS: JSON.stringify({ default: def.env.anonKey }),
      HSE_FUNCTION_NAME: def.name,
      HSE_FUNCTION_VERSION: String(def.version),
      HSE_ENTRY: def.entry,
      HSE_FN_MODULES: config.fnModulesUrl,
      NODE_ENV: 'production',
      TZ: 'UTC',
    };
    if (def.serviceKey) {
      env.SUPABASE_SERVICE_ROLE_KEY = def.env.serviceKey;
      env.SUPABASE_SECRET_KEYS = JSON.stringify({ default: def.env.serviceKey });
    }

    this.proc = fork(config.childScript, [], {
      execArgv: [
        '--permission', // Node permission model: nothing allowed unless listed below
        `--allow-fs-read=${def.dir}/`,
        `--allow-fs-read=${config.childScript}`,
        `--allow-fs-read=${config.fnModulesDir}/`,
        `--max-old-space-size=${def.memoryMb}`,
        '--disallow-code-generation-from-strings', // no eval / new Function
        '--disable-warning=ExperimentalWarning',
        '--no-addons',
      ],
      env,
      serialization: 'advanced',
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    const relay = (level: 'info' | 'error') => (chunk: Buffer) => {
      for (const line of chunk.toString('utf8').split('\n')) {
        if (line.trim()) writeLog(def.env, def.name, { kind: 'log', id: this.busy?.id ?? null, v: def.version, level, msg: line });
      }
    };
    this.proc.stdout?.on('data', relay('info'));
    this.proc.stderr?.on('data', relay('error'));

    this.ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        reject(new FnError(503, 'function_boot_timeout', 'Function took too long to start'));
        this.kill();
      }, 15_000);
      this.proc.on('message', (m: { type: string; message?: string }) => {
        if (m.type === 'ready') {
          clearTimeout(t);
          resolve();
        } else if (m.type === 'fatal') {
          clearTimeout(t);
          writeLog(def.env, def.name, { kind: 'log', id: null, v: def.version, level: 'error', msg: `Failed to start: ${m.message}` });
          reject(new FnError(500, 'function_boot_error', 'Function failed to start'));
        }
      });
      this.proc.on('exit', () => {
        clearTimeout(t);
        reject(new FnError(500, 'function_boot_error', 'Function failed to start'));
      });
    });
    this.ready.catch(() => {});

    this.proc.on('message', (m: { type: string; id?: string; status?: number; headers?: Array<[string, string]>; body?: Buffer; message?: string }) => {
      const p = this.busy;
      if (!p || m.id !== p.id) return;
      if (m.type === 'response') {
        this.finish();
        p.resolve({ status: m.status ?? 200, headers: m.headers ?? [], body: Buffer.from(m.body ?? Buffer.alloc(0)) });
      } else if (m.type === 'error') {
        this.finish();
        p.reject(new FnError(500, 'function_error', m.message ?? 'Function error'));
      }
    });
    this.proc.on('exit', (code, signal) => {
      this.dead = true;
      const p = this.busy;
      if (p) {
        this.finish();
        const oom = signal === 'SIGABRT' || code === 134;
        writeLog(def.env, def.name, {
          kind: 'log', id: p.id, v: def.version, level: 'error',
          msg: oom ? 'Function ran out of memory and was stopped' : `Function process stopped (code ${code ?? signal})`,
        });
        p.reject(new FnError(546, oom ? 'function_memory_limit' : 'function_crashed', oom ? 'Function ran out of memory' : 'Function crashed'));
      }
    });
  }

  private finish() {
    if (this.busy) clearTimeout(this.busy.timer);
    this.busy = null;
    this.lastUsed = Date.now();
    if (this.retired) this.kill();
  }

  run(id: string, req: FnRequest): Promise<FnResponse> {
    return new Promise((resolve, reject) => {
      if (this.dead) return reject(new FnError(503, 'function_restarting', 'Function is restarting, please retry'));
      const timer = setTimeout(() => {
        const p = this.busy;
        if (p?.id !== id) return;
        this.busy = null;
        writeLog(this.def.env, this.def.name, { kind: 'log', id, v: this.def.version, level: 'error', msg: `Timed out after ${this.def.timeoutSeconds}s` });
        this.kill();
        reject(new FnError(504, 'function_timeout', `Function timed out after ${this.def.timeoutSeconds} seconds`));
      }, this.def.timeoutSeconds * 1000);
      this.busy = { id, resolve, reject, timer };
      this.proc.send({ type: 'request', id, ...req });
    });
  }

  kill() {
    this.dead = true;
    if (this.proc.exitCode === null && !this.proc.killed) this.proc.kill('SIGKILL');
  }
}

// ---------------------------------------------------------------- pools

interface Waiter {
  resolve: (w: Worker) => void;
  reject: (e: FnError) => void;
}

const workers = new Map<string, Worker[]>();
const queues = new Map<string, Waiter[]>();
const total = () => [...workers.values()].reduce((n, ws) => n + ws.length, 0);

function prune(name: string) {
  const ws = (workers.get(name) ?? []).filter((w) => !w.dead);
  if (ws.length) workers.set(name, ws);
  else workers.delete(name);
  return ws;
}

async function acquire(def: FunctionDef): Promise<Worker> {
  const ws = prune(def.key);
  const free = ws.find((w) => !w.claimed && !w.busy && !w.retired && w.def.fingerprint === def.fingerprint);
  if (free) {
    free.claimed = true;
    return free;
  }
  const current = ws.filter((w) => !w.retired);
  if (current.length < config.maxWorkersPerFunction && total() >= config.maxWorkersTotal) {
    // Server-wide limit reached: make room by stopping an idle process of another function.
    const idle = [...workers.values()].flat().find((w) => !w.busy && !w.claimed);
    if (!idle) throw new FnError(503, 'functions_busy', 'All function slots are busy, please retry');
    idle.kill();
    for (const n of [...workers.keys()]) prune(n);
  }
  if (current.length < config.maxWorkersPerFunction) {
    const w = new Worker(def);
    w.claimed = true;
    ws.push(w);
    workers.set(def.key, ws);
    try {
      await w.ready;
    } catch (e) {
      w.kill();
      prune(def.key);
      throw e;
    }
    return w;
  }
  const q = queues.get(def.key) ?? [];
  if (q.length >= config.maxQueuePerFunction) throw new FnError(503, 'function_busy', 'Function is busy, please retry');
  return new Promise((resolve, reject) => {
    q.push({ resolve, reject });
    queues.set(def.key, q);
  });
}

function release(def: FunctionDef, w: Worker) {
  const next = queues.get(def.key)?.shift();
  if (next && !w.dead && !w.retired && !w.busy) return next.resolve(w); // stays claimed
  w.claimed = false;
  if (next) acquire(def).then(next.resolve, next.reject);
}

export async function invoke(def: FunctionDef, req: FnRequest): Promise<{ id: string; res: FnResponse }> {
  const id = randomUUID();
  const w = await acquire(def);
  try {
    return { id, res: await w.run(id, req) };
  } finally {
    release(def, w);
  }
}

/** A new version or settings: old processes finish their current request, then stop. */
export function retireChanged(env: FnEnv, fns: Map<string, FunctionDef>) {
  const prefix = `${env.id}:`;
  for (const [key, ws] of workers) {
    if (!key.startsWith(prefix)) continue;
    const def = fns.get(key.slice(prefix.length));
    for (const w of ws) {
      if (!def || w.def.fingerprint !== def.fingerprint) {
        w.retired = true;
        if (!w.busy && !w.claimed) w.kill();
      }
    }
    prune(key);
  }
  for (const [key, q] of queues) {
    if (key.startsWith(prefix) && !fns.has(key.slice(prefix.length))) {
      q.splice(0).forEach((x) => x.reject(new FnError(404, 'not_found', 'Function not found')));
      queues.delete(key);
    }
  }
}

/** Stop processes that have been idle for a while. */
export function reapIdle() {
  const cutoff = Date.now() - config.idleSeconds * 1000;
  for (const [name, ws] of workers) {
    for (const w of ws) if (!w.busy && !w.claimed && w.lastUsed < cutoff) w.kill();
    prune(name);
  }
}

export const stats = () => ({ processes: total() });
