// HSE Auth — entry point
import Fastify from 'fastify';
import { config } from './config.js';
import { pool, projects } from './db.js';
import { PROJECT_HEADER, type Env } from './projects.js';

declare module 'fastify' {
  interface FastifyRequest {
    hseEnv?: Env;
  }
}
import { AuthError, E } from './errors.js';
import { isInternalEmail, requireApiKey } from './guards.js';
import { publicRoutes } from './routes/public.js';
import { adminRoutes } from './routes/admin.js';
import { oauthRoutes } from './routes/oauth.js';
import { mfaRoutes } from './routes/mfa.js';

const app = Fastify({
  trustProxy: true, // only Nginx can reach this service (private network); it sets X-Forwarded-For
  bodyLimit: 16 * 1024,
  logger: {
    level: config.isProduction ? 'info' : 'debug',
    serializers: {
      // Never log query strings (email links carry secret tokens) or headers (keys).
      req: (req) => ({ method: req.method, url: (req.url ?? '').split('?')[0], ip: req.ip }),
    },
  },
});

// JSON body parser that accepts empty bodies and drops prototype-pollution keys.
app.removeContentTypeParser('application/json');
app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
  const text = typeof body === 'string' ? body : body.toString('utf8');
  if (!text.trim()) return done(null, {});
  try {
    done(null, JSON.parse(text, (k, v) => (k === '__proto__' || k === 'constructor' ? undefined : v)));
  } catch {
    done(E.validation('Invalid JSON body'), undefined);
  }
});

// Apple's sign-in returns to /callback as a form POST.
app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 16 * 1024 }, (_req, body, done) => {
  const out: Record<string, string> = {};
  for (const [k, v] of new URLSearchParams(String(body))) if (k !== '__proto__' && k !== 'constructor') out[k] = v;
  done(null, out);
});

// Every endpoint needs a valid project API key — except health, browser redirects (email links
// and the Google / Apple sign-in round trip) and emails from the messaging service.
const NO_KEY = new Set(['GET /health', 'GET /captcha/challenge', 'GET /verify', 'GET /authorize', 'GET /callback', 'POST /callback', 'GET /.well-known/jwks.json']);
app.addHook('onRequest', async (req, reply) => {
  const path = (req.url ?? '').split('?')[0];
  // Which project environment (docs/TECHNICAL.md): set by the gateway from /p/<ref>/…
  const env = await projects.resolve(req.headers[PROJECT_HEADER]);
  if (!env) return reply.code(404).send({ code: 404, error_code: 'project_not_found', msg: 'Project not found' });
  req.hseEnv = env;
  if (NO_KEY.has(`${req.method} ${path}`)) return;
  if (isInternalEmail(req)) return; // messaging has its own key for emails, not an API key
  await projects.run(env, () => requireApiKey(req));
});
// The handler runs inside its environment (set here, after the body was read, so it is kept).
app.addHook('preHandler', (req, _reply, done) => (req.hseEnv ? projects.run(req.hseEnv, done) : done()));

app.addHook('onSend', async (_req, reply, payload) => {
  reply.header('Cache-Control', 'no-store');
  return payload;
});

app.setErrorHandler((err, req, reply) => {
  if (err instanceof AuthError) {
    return reply.code(err.status).send({ code: err.status, error_code: err.errorCode, msg: err.message });
  }
  const status = (err as { statusCode?: number }).statusCode;
  if (status && status >= 400 && status < 500) {
    return reply.code(status).send({ code: status, error_code: 'bad_request', msg: 'Bad request' });
  }
  req.log.error(err);
  return reply.code(500).send({ code: 500, error_code: 'unexpected_failure', msg: 'Internal server error' });
});

app.setNotFoundHandler((_req, reply) => reply.code(404).send({ code: 404, error_code: 'not_found', msg: 'Not found' }));

await app.register(publicRoutes);
await app.register(adminRoutes);
await app.register(oauthRoutes);
await app.register(mfaRoutes);

// Housekeeping: purge expired tokens and old revoked sessions every hour.
async function cleanup(): Promise<void> {
  await projects.forEach(async () => {
    await pool.query(`DELETE FROM auth.one_time_tokens WHERE expires_at < now() - interval '1 day'`);
    await pool.query(`DELETE FROM auth.refresh_tokens WHERE expires_at < now()`);
    await pool.query(`DELETE FROM auth.sessions WHERE revoked_at < now() - interval '30 days'`);
    await pool.query(`DELETE FROM auth.audit_log WHERE created_at < now() - interval '180 days'`);
    await pool.query(`DELETE FROM auth.flow_state WHERE expires_at < now() - interval '1 day'`);
    await pool.query(`DELETE FROM auth.mfa_challenges WHERE expires_at < now() - interval '1 day'`);
  }, 'cleanup');
}

async function main(): Promise<void> {
  // Own tables in every project environment, before anything else uses them.
  // (the first project must be ready; another environment failing is logged and retried on use)
  for (const env of await projects.all()) {
    if (env.isDefault) await projects.prepare(env);
    else await projects.prepare(env).catch(() => {});
  }
  await cleanup();
  setInterval(cleanup, 3_600_000).unref();
  await app.listen({ host: '0.0.0.0', port: config.port });
  app.log.info('HSE Auth ready');
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, async () => {
    await app.close().catch(() => {});
    await projects.end().catch(() => {});
    process.exit(0);
  });
}

main().catch((err) => {
  console.error('HSE Auth failed to start:', err);
  process.exit(1);
});
