import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { envApiKey } from './envkeys.js';
import type { Env } from './projects.js';

// The project environment of the current request (set by db.ts; docs/TECHNICAL.md).
let currentEnv: () => Env | undefined = () => undefined;
export function setEnvSource(fn: () => Env | undefined) {
  currentEnv = fn;
}
const otherEnv = () => {
  const e = currentEnv();
  return e && !e.isDefault ? e : undefined;
};
function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

const env = process.env.HSE_ENV ?? 'development';

/** The product's name (the dashboard shows the project's own name; this is what it runs on). */
export const PRODUCT_NAME = 'HSE - BEnd';
const productVersion = (() => {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? '';
  } catch {
    return '';
  }
})();

// Name shown in the dashboard (sidebar, login, tab title). Plain text only: control and
// formatting characters are removed and the length is capped. React escapes it on render.
function displayName(): string {
  for (const v of [process.env.PROJECT_DISPLAY_NAME, process.env.COMPOSE_PROJECT_NAME]) {
    const clean = (v ?? '')
      .replace(/^["']|["']$/g, '')
      .replace(/[\p{Cc}\p{Cf}<>]/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (clean) return [...clean].slice(0, 60).join('');
  }
  return PRODUCT_NAME;
}

export const config = {
  env,
  isProduction: env === 'production',
  productName: PRODUCT_NAME,
  productVersion,
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: required('DATABASE_URL'),
  // AI assistants' read-only queries connect as hse_ai (never the superuser). Empty = AI queries off.
  aiDatabaseUrl: (() => {
    const pw = process.env.AI_DB_PASSWORD;
    if (!pw) return '';
    const u = new URL(required('DATABASE_URL'));
    u.username = 'hse_ai';
    u.password = pw;
    return u.toString();
  })(),
  authUrl: (process.env.AUTH_INTERNAL_URL ?? 'http://auth:9999').replace(/\/$/, ''),
  storageUrl: (process.env.STORAGE_INTERNAL_URL ?? 'http://storage:5000').replace(/\/$/, ''),
  restAdminUrl: (process.env.REST_ADMIN_URL ?? 'http://rest:3001').replace(/\/$/, ''),
  messagingUrl: (process.env.MESSAGING_INTERNAL_URL ?? 'http://messaging:4100').replace(/\/$/, ''),
  realtimeUrl: (process.env.REALTIME_INTERNAL_URL ?? 'http://realtime:4000').replace(/\/$/, ''),
  gatewayUrl: (process.env.GATEWAY_INTERNAL_URL ?? 'http://gateway:8080').replace(/\/$/, ''),
  // The install's address; apiExternalUrl / anonKey / serviceRoleKey below follow the selected
  // project environment (its own /p/<ref> address and keys).
  apiBaseUrl: required('API_EXTERNAL_URL').replace(/\/$/, ''),
  get apiExternalUrl(): string {
    return `${this.apiBaseUrl}${otherEnv()?.path ?? ''}`;
  },
  get anonKey(): string {
    const e = otherEnv();
    return e ? envApiKey(this.jwtSecret, e, 'anon') : required('ANON_KEY');
  },
  get serviceRoleKey(): string {
    const e = otherEnv();
    return e ? envApiKey(this.jwtSecret, e, 'service_role') : required('SERVICE_ROLE_KEY');
  },
  jwtSecret: required('JWT_SECRET'),
  projectName: displayName(),
  // Its own web address on the server (optional, e.g. dashboard.example.com; HTTPS by Caddy). Empty = SSH tunnel only.
  publicDomain: (process.env.DASHBOARD_DOMAIN ?? '').trim().toLowerCase(),
  // Host names the dashboard answers to (plus its own address and any in DASHBOARD_ALLOWED_HOSTS, comma-separated).
  allowedHosts: new Set(
    ['localhost', '127.0.0.1', '[::1]', process.env.DASHBOARD_DOMAIN ?? '', ...(process.env.DASHBOARD_ALLOWED_HOSTS ?? '').split(',')]
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  ),
  sessionHours: Number(process.env.DASHBOARD_SESSION_HOURS ?? 12),
  // Functions: deployed code goes to this folder (shared with the functions service, which
  // reads it); their logs are read from the second one. Secrets are encrypted with a key
  // derived from JWT_SECRET (the functions service derives the same key).
  // (other project environments: their own folder _envs/<ref> and their own secrets key)
  functionsBaseDir: process.env.FUNCTIONS_DIR ?? '/data/functions',
  functionLogsBaseDir: process.env.FUNCTION_LOGS_DIR ?? '/data/function-logs',
  get functionsDir(): string {
    const e = otherEnv();
    return e ? join(this.functionsBaseDir, '_envs', e.ref) : this.functionsBaseDir;
  },
  get functionLogsDir(): string {
    const e = otherEnv();
    return e ? join(this.functionLogsBaseDir, '_envs', e.ref) : this.functionLogsBaseDir;
  },
  get functionsSecretsKey(): Buffer {
    return createHash('sha256').update(`hse-functions-secrets:${otherEnv()?.dataSecret ?? required('JWT_SECRET')}`).digest();
  },
  // Messaging provider secrets (Apple .p8, Google service account, WhatsApp token): same idea.
  totpKey: createHash('sha256').update(`hse-dashboard-totp:${required('JWT_SECRET')}`).digest(),
  // Messaging provider secrets (Apple .p8, Google service account, WhatsApp token): own key,
  // shared only with the messaging service (which never gets JWT_SECRET). Older installs used a
  // key derived from JWT_SECRET: those values are re-encrypted at start.
  messagingSecretsKey: createHash('sha256')
    .update(`hse-messaging-secrets:${process.env.MESSAGING_SECRETS_KEY || required('JWT_SECRET')}`)
    .digest(),
  legacyMessagingSecretsKey: createHash('sha256').update(`hse-messaging-secrets:${required('JWT_SECRET')}`).digest(),
};
