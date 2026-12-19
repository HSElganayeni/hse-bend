// Project environments (docs/TECHNICAL.md). This service has no database: the dashboard writes
// the list of environments to the functions volume (_envs/index.json) and each environment's
// functions to _envs/<ref>/. The first project keeps the top folder, as before. Keys and
// secrets of an environment are derived from JWT_SECRET, exactly like the other services do.
import { createHash } from 'node:crypto';
import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { config } from './config.js';
import { envApiKey, envDataSecret, envJwtSecret, envPath, REF_RE } from './envkeys.js';

export interface FnEnv {
  id: string;
  ref: string;
  isDefault: boolean;
  /** token secret (HS256: API keys, older tokens) */
  jwtSecret: string;
  /** raised by a key reset: older signing keys are no longer trusted */
  keyVersion: number;
  /** protects function secrets at rest (same derivation as the dashboard) */
  secretsKey: Buffer;
  anonKey: string;
  serviceKey: string;
  /** '' or /p/<ref> */
  path: string;
  functionsDir: string;
  logsDir: string;
}

const secretsKeyOf = (jwtSecret: string) => createHash('sha256').update(`hse-functions-secrets:${jwtSecret}`).digest();

export const defaultEnv: FnEnv = {
  id: 'default',
  ref: '',
  isDefault: true,
  jwtSecret: config.jwtSecretText,
  keyVersion: 0,
  secretsKey: config.secretsKey,
  anonKey: config.anonKey,
  serviceKey: config.serviceKey,
  path: '',
  functionsDir: config.functionsDir,
  logsDir: config.logsDir,
};

let envs = new Map<string, FnEnv>(); // other environments, by ref
let lastMtime = -1;

/** Re-reads _envs/index.json when it changed. */
export async function reloadEnvs(): Promise<void> {
  const file = join(config.functionsDir, '_envs', 'index.json');
  let mtime = 0;
  try {
    mtime = (await stat(file)).mtimeMs;
  } catch {
    if (lastMtime !== 0) envs = new Map();
    lastMtime = 0;
    return;
  }
  if (mtime === lastMtime) return;
  let list: { id?: unknown; ref?: unknown; createdAt?: unknown; keyVersion?: unknown }[];
  let deleted: unknown[];
  try {
    const j = JSON.parse(await readFile(file, 'utf8'));
    list = j.environments ?? [];
    deleted = Array.isArray(j.deleted) ? j.deleted : [];
  } catch {
    return; // being written
  }
  lastMtime = mtime;
  const next = new Map<string, FnEnv>();
  for (const e of list) {
    if (typeof e.id !== 'string' || typeof e.ref !== 'string' || !REF_RE.test(e.ref) || typeof e.createdAt !== 'string') continue;
    const keyVersion = Number.isInteger(e.keyVersion) ? (e.keyVersion as number) : 0;
    const base = { id: e.id, ref: e.ref, isDefault: false, createdAt: e.createdAt, keyVersion };
    const secret = envJwtSecret(config.jwtSecretText, base);
    next.set(e.ref, {
      id: e.id,
      ref: e.ref,
      isDefault: false,
      jwtSecret: secret,
      keyVersion,
      secretsKey: secretsKeyOf(envDataSecret(config.jwtSecretText, base)), // unchanged by a key reset
      anonKey: envApiKey(config.jwtSecretText, base, 'anon'),
      serviceKey: envApiKey(config.jwtSecretText, base, 'service_role'),
      path: envPath(base),
      functionsDir: join(config.functionsDir, '_envs', e.ref),
      logsDir: join(config.logsDir, '_envs', e.ref),
    });
  }
  envs = next;
  // logs of deleted environments (docs/TECHNICAL.md); not when the name is in use again
  for (const ref of deleted) {
    if (typeof ref !== 'string' || !REF_RE.test(ref) || next.has(ref)) continue;
    await rm(join(config.logsDir, '_envs', ref), { recursive: true, force: true }).catch(() => {});
  }
}

/** The environment a request is for ('' = the first project); null when unknown. */
export function envFor(ref: string | string[] | undefined): FnEnv | null {
  const r = Array.isArray(ref) ? ref[0] : ref;
  if (!r) return defaultEnv;
  return envs.get(r) ?? null;
}

export const allEnvs = (): FnEnv[] => [defaultEnv, ...envs.values()];
