// Reads what the dashboard deployed: /data/functions/manifest.json + <name>/<version>/index.mjs.
// The dashboard is the only writer (the database is the source of truth); this folder is read-only here.
import { createDecipheriv, createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { FnEnv } from './envs.js';

export type Access = 'signed_in' | 'api_key' | 'public';

export interface FunctionDef {
  /** the project environment it belongs to (docs/TECHNICAL.md) */
  env: FnEnv;
  /** unique across environments: <env id>:<name> */
  key: string;
  name: string;
  version: number;
  access: Access;
  timeoutSeconds: number;
  memoryMb: number;
  serviceKey: boolean; // gets SUPABASE_SERVICE_ROLE_KEY
  secrets: Record<string, string>;
  dir: string;
  entry: string;
  /** Changes whenever anything that affects the running process changes. */
  fingerprint: string;
}

interface ManifestEntry {
  version: number;
  access: Access;
  timeout_s: number;
  memory_mb: number;
  service_key: boolean;
  secrets: string | null; // base64(iv[12] | tag[16] | ciphertext) of a JSON object
}

export const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const ACCESS = new Set<Access>(['signed_in', 'api_key', 'public']);

// Loaded functions, per project environment.
const byEnv = new Map<string, { functions: Map<string, FunctionDef>; mtime: number; keyVersion: number }>();
let listeners: Array<(env: FnEnv, fns: Map<string, FunctionDef>) => void> = [];

export const getFunction = (env: FnEnv, name: string) => byEnv.get(env.id)?.functions.get(name);
export const allFunctions = () => [...byEnv.values()].reduce((n, e) => n + e.functions.size, 0);
export const onChange = (fn: (env: FnEnv, fns: Map<string, FunctionDef>) => void) => listeners.push(fn);

/** An environment that was removed: its functions stop. */
export function dropEnv(env: FnEnv) {
  if (!byEnv.delete(env.id)) return;
  listeners.forEach((l) => l(env, new Map()));
}
export const loadedEnvIds = () => [...byEnv.keys()];

function decryptSecrets(env: FnEnv, blob: string | null): Record<string, string> {
  if (!blob) return {};
  const raw = Buffer.from(blob, 'base64');
  const d = createDecipheriv('aes-256-gcm', env.secretsKey, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  const json = Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  const obj = JSON.parse(json) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
}

/** Loads the manifest if it (or the environment's keys) changed. Invalid entries are skipped (and logged), never fatal. */
export async function reload(env: FnEnv, log: (m: string) => void): Promise<void> {
  const file = join(env.functionsDir, 'manifest.json');
  const cur = byEnv.get(env.id);
  let mtime: number;
  try {
    mtime = (await stat(file)).mtimeMs;
  } catch {
    if (!cur || cur.mtime !== 0) {
      byEnv.set(env.id, { functions: new Map(), mtime: 0, keyVersion: env.keyVersion });
      listeners.forEach((l) => l(env, new Map()));
    }
    return;
  }
  // a key reset too: loaded functions hold the keys they check callers with (and get in their env)
  if (mtime === cur?.mtime && env.keyVersion === cur.keyVersion) return;
  let parsed: { functions?: Record<string, ManifestEntry> };
  try {
    parsed = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return; // being written; try again on the next tick
  }
  const next = new Map<string, FunctionDef>();
  for (const [name, e] of Object.entries(parsed.functions ?? {})) {
    try {
      if (!NAME_RE.test(name) || !Number.isInteger(e.version) || e.version < 1 || !ACCESS.has(e.access)) {
        throw new Error('invalid entry');
      }
      const dir = join(env.functionsDir, name, String(e.version));
      const secrets = decryptSecrets(env, e.secrets);
      next.set(name, {
        env,
        key: `${env.id}:${name}`,
        name,
        version: e.version,
        access: e.access,
        timeoutSeconds: Math.min(300, Math.max(1, Math.floor(e.timeout_s) || 60)),
        memoryMb: Math.min(1024, Math.max(32, Math.floor(e.memory_mb) || 128)),
        serviceKey: e.service_key !== false,
        secrets,
        dir,
        entry: join(dir, 'index.mjs'),
        // Secrets are re-encrypted on every publish, so compare their decrypted values.
        fingerprint: createHash('sha256')
          .update(JSON.stringify([env.keyVersion, e.version, e.timeout_s, e.memory_mb, e.service_key, Object.entries(secrets).sort()]))
          .digest('hex'),
      });
    } catch (err) {
      log(`skipping function "${name}": ${(err as Error).message}`);
    }
  }
  byEnv.set(env.id, { functions: next, mtime, keyVersion: env.keyVersion });
  log(`loaded ${next.size} function(s)${env.isDefault ? '' : ` in ${env.ref}`}`);
  listeners.forEach((l) => l(env, next));
}
