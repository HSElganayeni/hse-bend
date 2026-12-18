// HSE Functions — the process one function runs in.
// Started by the runtime with Node's permission model: it can only read its own code and
// the allowed packages, can't write files, start programs, use workers or eval strings.
// Its environment holds only its own secrets and the HSE/Supabase connection values.
import { isBuiltin, registerHooks } from 'node:module';

const ENTRY = process.env.HSE_ENTRY;
const FN_MODULES = process.env.HSE_FN_MODULES; // file URL of the allowed node_modules folder (ends with /)
const RUNTIME_ENV = new Set(['HSE_ENTRY', 'HSE_FN_MODULES']);

// Supabase-style imports → the bundled @supabase/supabase-js; anything else is refused.
const SUPABASE_JS = /^(?:npm:|jsr:)?@supabase\/supabase-js(?:@[^/]*)?$|^https:\/\/esm\.sh\/@supabase\/supabase-js(?:@[^/?]*)?(?:\?.*)?$/;
const TYPES_ONLY = /edge-runtime\.d\.ts$|^jsr:@supabase\/functions-js(?:@[^/]*)?\/edge-runtime\.d\.ts$/;

registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ?? '';
    if (parent.startsWith(FN_MODULES)) return next(specifier, context); // inside allowed packages
    if (specifier.startsWith('node:')) return next(specifier, context);
    if (TYPES_ONLY.test(specifier)) return { url: 'data:text/javascript,export {}', shortCircuit: true };
    if (SUPABASE_JS.test(specifier)) {
      return next('@supabase/supabase-js', { ...context, parentURL: `${FN_MODULES}_entry.mjs` });
    }
    if (parent === import.meta.url) return next(specifier, context); // the runtime loading the function
    if (isBuiltin(specifier)) return next(specifier, context); // "crypto", "fs", …
    throw new Error(
      `Import "${specifier}" is not available. Functions can import Node built-ins (node:…) and @supabase/supabase-js.`,
    );
  },
});

let handler = null;
globalThis.Deno = {
  serve(a, b) {
    const h = typeof a === 'function' ? a : typeof b === 'function' ? b : a?.handler;
    if (typeof h !== 'function') throw new Error('Deno.serve needs a handler function');
    handler = h;
  },
  env: {
    get: (k) => (RUNTIME_ENV.has(k) ? undefined : process.env[k]),
    has: (k) => !RUNTIME_ENV.has(k) && k in process.env,
    toObject: () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !RUNTIME_ENV.has(k))),
  },
};

const send = (m) => process.send?.(m);

try {
  const mod = await import(ENTRY);
  if (!handler && typeof mod.default === 'function') handler = mod.default;
  if (!handler && typeof mod.default?.fetch === 'function') handler = (req) => mod.default.fetch(req);
  if (!handler) throw new Error('No handler: call Deno.serve(handler) or export default a function (req) => Response');
  send({ type: 'ready' });
} catch (e) {
  send({ type: 'fatal', message: e instanceof Error ? e.message : String(e) });
  setTimeout(() => process.exit(1), 50);
}

process.on('message', async (m) => {
  if (!m || m.type !== 'request') return;
  try {
    const init = { method: m.method, headers: m.headers };
    if (m.body && m.method !== 'GET' && m.method !== 'HEAD') init.body = m.body;
    let res = await handler(new Request(m.url, init));
    if (!(res instanceof Response)) {
      res = res === undefined ? new Response(null, { status: 204 }) : Response.json(res);
    }
    const body = Buffer.from(await res.arrayBuffer());
    send({ type: 'response', id: m.id, status: res.status, headers: [...res.headers], body });
  } catch (e) {
    console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
    send({ type: 'error', id: m.id, message: e instanceof Error ? e.message : String(e) });
  }
});

// A function must never take the process down silently: report and let the runtime replace it.
process.on('unhandledRejection', (e) => console.error('Unhandled promise rejection:', e));
