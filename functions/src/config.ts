import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

const appDir = fileURLToPath(new URL('..', import.meta.url));
const int = (v: string | undefined, d: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Number.parseInt(v ?? '', 10) || d));

export const config = {
  port: Number(process.env.PORT ?? 9000),
  jwtSecretText: required('JWT_SECRET'),
  // Key that protects function secrets at rest (same derivation as the dashboard)
  secretsKey: createHash('sha256').update(`hse-functions-secrets:${required('JWT_SECRET')}`).digest(),
  anonKey: required('ANON_KEY'),
  serviceKey: required('SERVICE_ROLE_KEY'),
  // How functions reach the stack (through the gateway, like any app)
  gatewayUrl: (process.env.GATEWAY_INTERNAL_URL ?? 'http://gateway:8080').replace(/\/$/, ''),
  publicUrl: (process.env.API_EXTERNAL_URL ?? 'http://localhost:8000').replace(/\/$/, ''),
  functionsDir: process.env.FUNCTIONS_DIR ?? '/data/functions',
  logsDir: process.env.FUNCTION_LOGS_DIR ?? '/data/logs',
  childScript: process.env.FUNCTIONS_CHILD ?? join(appDir, 'runtime', 'child.mjs'),
  fnModulesDir: process.env.FUNCTIONS_MODULES_DIR ?? join(appDir, 'fn-modules'),
  get fnModulesUrl(): string {
    return pathToFileURL(this.fnModulesDir).href.replace(/\/?$/, '/');
  },
  maxBodyBytes: int(process.env.FUNCTIONS_MAX_BODY_MB, 10, 1, 50) * 1024 * 1024,
  maxWorkersPerFunction: int(process.env.FUNCTIONS_MAX_WORKERS, 4, 1, 32),
  maxWorkersTotal: int(process.env.FUNCTIONS_MAX_PROCESSES, 24, 1, 200),
  maxQueuePerFunction: 50,
  idleSeconds: int(process.env.FUNCTIONS_IDLE_SECONDS, 60, 5, 3600),
};
