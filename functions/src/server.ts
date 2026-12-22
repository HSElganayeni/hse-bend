// HSE Functions — Supabase-compatible /functions/v1/<name>.
// Only reachable through the gateway. Access is checked here (not only at the gateway),
// so a call that skips the gateway gets exactly the same checks.
import { createHash } from 'node:crypto';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { verifyToken } from './tokens.js';
import { config } from './config.js';
import { writeLog } from './logs.js';
import { FnError, invoke, reapIdle, retireChanged, stats } from './pool.js';
import { allEnvs, envFor, reloadEnvs, type FnEnv } from './envs.js';
import { allFunctions, dropEnv, getFunction, loadedEnvIds, NAME_RE, onChange, reload, type FunctionDef } from './registry.js';

const app = Fastify({
  logger: { level: 'info', redact: ['req.headers.authorization', 'req.headers.apikey'] },
  bodyLimit: config.maxBodyBytes,
  trustProxy: true,
});

// Bodies are passed to the function untouched.
app.removeAllContentTypeParsers();
app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

const err = (reply: FastifyReply, status: number, code: string, msg: string) =>
  reply.code(status).type('application/json').send({ code: status, error_code: code, msg });

// ---------------------------------------------------------------- access checks
type Claims = { role?: string; sub?: string; session_id?: string };

async function verify(env: FnEnv, token: string | undefined): Promise<Claims | null> {
  if (!token) return null;
  try {
    return (await verifyToken(token, env)) as Claims; // HS256 or ES256 (tokens.ts)
  } catch {
    return null;
  }
}

// Signed-in users: the session must still be active (logged out / banned users are refused).
const sessionCache = new Map<string, { ok: boolean; until: number }>();
async function sessionActive(env: FnEnv, token: string): Promise<boolean> {
  const key = createHash('sha256').update(`${env.id}:${token}`).digest('hex');
  const hit = sessionCache.get(key);
  if (hit && hit.until > Date.now()) return hit.ok;
  let ok = false;
  try {
    const r = await fetch(`${config.gatewayUrl}${env.path}/auth/v1/user`, {
      headers: { apikey: env.anonKey, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    ok = r.ok;
  } catch {
    ok = false;
  }
  if (sessionCache.size > 5000) sessionCache.clear();
  sessionCache.set(key, { ok, until: Date.now() + (ok ? 15_000 : 5_000) });
  return ok;
}

function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  return typeof h === 'string' && /^bearer /i.test(h) ? h.slice(7).trim() : undefined;
}

/** Returns an error to send, or null when the caller may run the function. */
async function checkAccess(def: FunctionDef, req: FastifyRequest): Promise<[number, string, string] | null> {
  if (def.access === 'public') return null;
  const auth = await verify(def.env, bearer(req));
  if (def.access === 'api_key') {
    const key = auth ?? (await verify(def.env, typeof req.headers.apikey === 'string' ? req.headers.apikey : undefined));
    if (key && ['anon', 'authenticated', 'service_role'].includes(key.role ?? '')) return null;
    return [401, 'no_api_key', 'A valid API key is required'];
  }
  // signed_in
  if (auth?.role === 'service_role') return null;
  if (auth?.role === 'authenticated' && auth.sub && (await sessionActive(def.env, bearer(req)!))) return null;
  return [401, 'not_signed_in', 'Sign in to use this function'];
}

// ---------------------------------------------------------------- routes
app.get('/health', { logLevel: 'warn' }, async () => ({ ok: true, functions: allFunctions(), ...stats() }));
app.get('/functions/v1/_health', async () => ({ ok: true }));

const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'te', 'trailer', 'host', 'content-length']);

async function handle(req: FastifyRequest, reply: FastifyReply) {
  const m = /^\/functions\/v1\/([^/?]+)(\/[^?]*)?(\?.*)?$/.exec(req.url);
  const name = (m?.[1] ?? '').toLowerCase(); // names are in small letters here; apps from Supabase may call "SendEmail"
  if (!NAME_RE.test(name)) return err(reply, 404, 'not_found', 'Function not found');
  // Which project environment (docs/TECHNICAL.md): set by the gateway from /p/<ref>/…
  const env = envFor(req.headers['x-hse-project']);
  if (!env) return err(reply, 404, 'project_not_found', 'Project not found');
  const def = getFunction(env, name);
  if (!def) return err(reply, 404, 'not_found', 'Function not found');

  const denied = await checkAccess(def, req);
  if (denied) return err(reply, ...denied);

  const headers: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || HOP.has(k)) continue;
    for (const x of Array.isArray(v) ? v : [v]) headers.push([k, x]);
  }
  const path = `/functions/v1/${name}${m?.[2] ?? ''}`;
  const started = Date.now();
  try {
    const { id, res } = await invoke(def, {
      method: req.method,
      url: `${config.publicUrl}${env.path}${path}${m?.[3] ?? ''}`,
      headers,
      body: Buffer.isBuffer(req.body) && req.body.length ? req.body : null,
    });
    writeLog(env, name, { kind: 'request', id, v: def.version, method: req.method, path, status: res.status, ms: Date.now() - started });
    if (res.body.length > config.maxBodyBytes) return err(reply, 500, 'response_too_large', 'Function response is too large');
    reply.code(res.status);
    for (const [k, v] of res.headers) if (!HOP.has(k.toLowerCase())) reply.header(k, v);
    return reply.send(res.body);
  } catch (e) {
    const fe = e instanceof FnError ? e : new FnError(500, 'function_error', 'Function error');
    writeLog(env, name, { kind: 'request', id: '-', v: def.version, method: req.method, path, status: fe.status, ms: Date.now() - started, error: fe.code });
    if (fe.status === 503) reply.header('Retry-After', '2');
    return err(reply, fe.status, fe.code, fe.message);
  }
}

app.route({ method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'], url: '/functions/v1/*', handler: handle });

// ---------------------------------------------------------------- start
onChange((env, fns) => retireChanged(env, fns));
const log = (msg: string) => app.log.info(msg);
async function reloadAll() {
  await reloadEnvs();
  const envs = allEnvs();
  for (const env of envs) await reload(env, log);
  for (const id of loadedEnvIds()) {
    if (!envs.some((e) => e.id === id)) dropEnv({ ...envs[0]!, id }); // removed environment
  }
}
await reloadAll();
setInterval(() => void reloadAll().catch((e) => app.log.error(e)), 1000).unref();
setInterval(reapIdle, 10_000).unref();

await app.listen({ host: '0.0.0.0', port: config.port });
