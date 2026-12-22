// HSE Dashboard — server entry point
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { config } from './config.js';
import { controlPool, projects } from './db.js';
import type { Env } from './projects.js';
import { changeRoutes } from './changes.js';
import { deleteDueEnvironments, failInterrupted, projectRoutes, writeEnvIndex } from './projects-admin.js';
import { migrate } from './migrate.js';
import { ApiError } from './errors.js';
import { adminAuthRoutes, loadAdmin, printSetupCodeIfNeeded, requireAdmin } from './admin-auth.js';
import { tableRoutes } from './routes/tables.js';
import { databaseRoutes } from './routes/database.js';
import { dbCodeRoutes } from './routes/dbcode.js';
import { schemaRoutes } from './routes/schemas.js';
import { otherRoutes } from './routes/other.js';
import { storageRoutes } from './routes/storage.js';
import { securityRoutes } from './routes/security.js';
import { functionsRoutes } from './routes/functions.js';
import { automationRoutes } from './routes/automations.js';
import { realtimeRoutes } from './routes/realtime.js';
import { messagingRoutes, prepareMessaging } from './routes/messaging.js';
import { policiesRoutes } from './routes/policies.js';
import { mcpRoutes } from './mcp.js';
import { alertRoutes, startAlerts } from './alerts.js';
import { publish } from './functions-store.js';

const PUBLIC_API = new Set(['/api/session', '/api/setup', '/api/login', '/api/login/2step', '/api/logout', '/api/join/check', '/api/join']);
const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');

/**
 * Who may tell the dashboard the visitor's address: Caddy, on its network (an IPv4 range like
 * 172.31.250.0/24). Not the network's gateway (its first address): the SSH tunnel's port can arrive from
 * there, and whoever uses it must not be able to fake an address. Empty or invalid = trust nobody.
 */
function trustedProxy(cidr: string): false | ((addr: string) => boolean) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr.trim());
  if (!m) return false;
  const bits = Number(m[5]);
  const parts = m.slice(1, 5).map(Number);
  if (bits < 8 || bits > 30 || parts.some((n) => n > 255)) return false;
  const toInt = ([a = 0, b = 0, c = 0, d = 0]: number[]) => ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  const net = (toInt(parts) & mask) >>> 0;
  const gateway = (net + 1) >>> 0;
  return (addr: string) => {
    const a = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
    if (!a) return false;
    const n = toInt(a.slice(1, 5).map(Number));
    return ((n & mask) >>> 0) === net && n !== gateway;
  };
}

const app = Fastify({
  bodyLimit: 1024 * 1024,
  // With its own web address the dashboard sits behind Caddy (HTTPS): believe the visitor's address and
  // "https" only from Caddy's network (DASHBOARD_TRUSTED_PROXY), never from anyone else.
  trustProxy: trustedProxy(process.env.DASHBOARD_TRUSTED_PROXY ?? ''),
  logger: {
    level: 'info',
    serializers: { req: (req) => ({ method: req.method, url: (req.url ?? '').split('?')[0] }) },
  },
});

await app.register(cookie);

// JSON parser that accepts empty bodies and drops prototype-pollution keys.
app.removeContentTypeParser('application/json');
app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
  const text = typeof body === 'string' ? body : body.toString('utf8');
  if (!text.trim()) return done(null, {});
  try {
    done(null, JSON.parse(text, (k, v) => (k === '__proto__' || k === 'constructor' ? undefined : v)));
  } catch {
    done(new ApiError(400, 'Invalid JSON body'), undefined);
  }
});

// Only answer to the names the dashboard is opened with (blocks DNS-rebinding attacks,
// where a web page tricks the browser into talking to this local port under another name).
app.addHook('onRequest', async (req, reply) => {
  const host = String(req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
  if (!config.allowedHosts.has(host)) {
    return reply.code(421).type('text/plain').send('Unknown host name for the HSE dashboard');
  }
});

// Security headers on every response.
app.addHook('onSend', async (req, reply, payload) => {
  if (req.url.startsWith('/api/storage/download')) {
    // A user's file: never run it as part of the dashboard.
    reply.header('Content-Security-Policy', "default-src 'none'; sandbox");
    reply.header('X-Frame-Options', 'DENY');
  } else if (req.url.startsWith('/email-preview')) {
    // Isolated email preview: inline styles allowed, no network, no inline scripts; framed only by the dashboard.
    reply.header(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src https: data:; font-src https: data:; frame-ancestors 'self'",
    );
    reply.header('X-Frame-Options', 'SAMEORIGIN');
  } else {
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    reply.header('X-Frame-Options', 'DENY');
  }
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('Cross-Origin-Opener-Policy', 'same-origin');
  if (req.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
  return payload;
});

// Email template preview page (loaded in a sandboxed iframe; receives HTML via postMessage).
app.get('/email-preview', async (_req, reply) =>
  reply.type('text/html').send('<!doctype html><html><head><meta charset="utf-8"><script src="/email-preview.js"></script></head><body style="margin:0"></body></html>'),
);
app.get('/email-preview.js', async (_req, reply) =>
  reply
    .type('application/javascript')
    .send(
      "window.addEventListener('message',function(e){if(e.source===window.parent&&typeof e.data==='string'){var d=new DOMParser().parseFromString(e.data,'text/html');document.body.setAttribute('style',d.body.getAttribute('style')||'');document.body.innerHTML=d.body.innerHTML;}});window.parent.postMessage('hse-preview-ready','*');",
    ),
);

declare module 'fastify' {
  interface FastifyRequest {
    hseEnv?: Env;
    /** an unknown project was asked for: answered 404, but only after the sign-in check */
    hseEnvMissing?: boolean;
  }
}

// The project environment picked in the dashboard (docs/TECHNICAL.md): the browser sends its ref.
// Everything a page reads or changes then happens in that environment's database and services.
app.addHook('onRequest', async (req) => {
  // (downloads opened by the browser can't send the header: they carry ?hse_project=)
  const q = (req.query ?? {}) as { hse_project?: string };
  const env = await projects.resolve(req.headers['x-hse-project'] ?? (req.method === 'GET' ? q.hse_project : undefined));
  if (!env) {
    // (not answered here: someone not signed in must not learn which projects exist)
    if (req.url.startsWith('/api/')) req.hseEnvMissing = true;
    req.hseEnv = projects.defaultEnv();
    return;
  }
  req.hseEnv = env;
});
app.addHook('preHandler', (req, _reply, done) => (req.hseEnv ? projects.run(req.hseEnv, done) : done()));

// Session + CSRF protection for the API.
app.addHook('onRequest', async (req) => {
  if (!req.url.startsWith('/api/')) return;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    // Custom header can't be sent cross-site without CORS (which we never enable).
    if (req.headers['x-hse-request'] !== '1') throw new ApiError(403, 'Request blocked (CSRF protection)');
    const origin = req.headers.origin;
    if (origin && originHost(origin) !== req.headers.host) throw new ApiError(403, 'Request blocked (bad origin)');
  }
  await loadAdmin(req);
  const path = req.url.split('?')[0]!;
  if (!PUBLIC_API.has(path)) requireAdmin(req);
  if (req.hseEnvMissing) throw new ApiError(404, 'Project not found (pick another one in the menu)');
});
/** The host of an Origin header; null for "null" or anything that isn't a URL. */
function originHost(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

app.setErrorHandler((err, req, reply) => {
  if (err instanceof ApiError) return reply.code(err.status).send({ error: err.message });
  const pgErr = err as { code?: string; message?: string; detail?: string };
  if (typeof pgErr.code === 'string' && /^[0-9A-Z]{5}$/.test(pgErr.code)) {
    // Database errors are shown to the admin (this is the database admin tool).
    return reply.code(400).send({ error: pgErr.message, detail: pgErr.detail ?? null, code: pgErr.code });
  }
  const status = (err as { statusCode?: number }).statusCode;
  if (status && status < 500) return reply.code(status).send({ error: 'Bad request' });
  req.log.error(err);
  return reply.code(500).send({ error: 'Internal server error' });
});

await app.register(adminAuthRoutes);
await app.register(projectRoutes);
await app.register(changeRoutes);
await app.register(tableRoutes);
await app.register(databaseRoutes);
await app.register(dbCodeRoutes);
await app.register(schemaRoutes);
await app.register(otherRoutes);
await app.register(storageRoutes);
await app.register(securityRoutes);
await app.register(functionsRoutes);
await app.register(automationRoutes);
await app.register(realtimeRoutes);
await app.register(messagingRoutes);
await app.register(policiesRoutes);
await app.register(mcpRoutes);
await app.register(alertRoutes);

app.get('/healthz', { logLevel: 'warn' }, async () => ({ status: 'ok' }));

if (existsSync(clientDir)) {
  await app.register(fastifyStatic, { root: clientDir, index: ['index.html'] });
  // Single-page app: unknown non-API paths serve index.html
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
    return reply.sendFile('index.html');
  });
}

async function main(): Promise<void> {
  // The install's own database must be ready; other project environments are best effort.
  await projects.run(projects.defaultEnv(), () => migrate((m) => app.log.info(m)));
  await failInterrupted().catch((e) => app.log.error({ err: e }, 'could not check for cut-off set-ups'));
  await projects.forEach(async (env) => {
    if (!env.isDefault) await migrate((m) => app.log.info(`${env.ref}: ${m}`));
    // Rebuild the deployed functions from the database (e.g. after a restore or a fresh volume).
    await publish().catch((e) => app.log.error({ err: e }, `could not publish functions (${env.ref || 'main'})`));
  }, 'dashboard setup');
  await writeEnvIndex().catch((e) => app.log.error({ err: e }, 'could not write the environment list'));
  await controlPool.query(`DELETE FROM hse_dashboard.sessions WHERE expires_at < now()`);
  await app.listen({ host: '0.0.0.0', port: config.port });
  // archived environments whose delete date has come (docs/TECHNICAL.md)
  setInterval(() => void deleteDueEnvironments(), 60_000).unref();
  await printSetupCodeIfNeeded((m) => console.log(m));
  await projects.forEach(
    () => prepareMessaging((m) => console.log(m)).catch((e) => console.error('messaging prepare failed:', (e as Error).message)),
    'messaging prepare',
  );
  startAlerts(app.log);
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    await app.close().catch(() => {});
    await projects.end().catch(() => {});
    process.exit(0);
  });
}

main().catch((err) => {
  console.error('HSE Dashboard failed to start:', err);
  process.exit(1);
});
