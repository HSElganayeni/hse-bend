// Functions: compile + check code, keep secrets encrypted, and publish what is deployed to
// the functions volume (manifest.json + <name>/<version>/index.mjs). The database is the
// source of truth; the volume is rebuilt from it on start and after every change.
import { execFile } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from './config.js';
import { pool } from './db.js';

export const FN_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
export const SECRET_KEY_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
export const RESERVED_SECRET = /^(SUPABASE_|HSE_|NODE_|SB_)|^(TZ|PATH|HOME)$/;
export const MAX_SOURCE = 512 * 1024;

// ---------------------------------------------------------------- secrets at rest
export function encrypt(text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', config.functionsSecretsKey, iv);
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

export function decrypt(blob: string): string {
  const raw = Buffer.from(blob, 'base64');
  const d = createDecipheriv('aes-256-gcm', config.functionsSecretsKey, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

// ---------------------------------------------------------------- compile + check
const strip = (nodeModule as unknown as {
  stripTypeScriptTypes: (code: string, opts: { mode: 'transform' | 'strip'; sourceMap?: boolean }) => string;
}).stripTypeScriptTypes;

const SUPABASE_JS = /^(?:npm:|jsr:)?@supabase\/supabase-js(?:@[^/]*)?$|^https:\/\/esm\.sh\/@supabase\/supabase-js(?:@[^/?]*)?(?:\?.*)?$/;
const TYPES_ONLY = /edge-runtime\.d\.ts$/;

function importsOf(code: string): string[] {
  const out = new Set<string>();
  const res = [
    /\bimport\s+(?:[\w*{}\s,$]+\s+from\s+)?["']([^"']+)["']/g,
    /\bexport\s+(?:\*|\{[^}]*\})\s+from\s+["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of res) for (const m of code.matchAll(re)) out.add(m[1]!);
  return [...out];
}

function checkImports(code: string): string | null {
  const bad = importsOf(code).filter(
    (s) => !(s.startsWith('node:') || nodeModule.isBuiltin(s) || SUPABASE_JS.test(s) || TYPES_ONLY.test(s)),
  );
  return bad.length
    ? `These imports are not available: ${bad.map((b) => `"${b}"`).join(', ')}. Functions can import Node built-ins (node:…) and @supabase/supabase-js.`
    : null;
}

/** TypeScript or JavaScript → a JavaScript module that the functions service can run. */
export async function compile(source: string): Promise<{ ok: true; code: string } | { ok: false; error: string }> {
  if (!source.trim()) return { ok: false, error: 'The function is empty' };
  if (source.length > MAX_SOURCE) return { ok: false, error: 'The function is too large (max 512 KB)' };
  let code: string;
  try {
    code = strip(source, { mode: 'transform', sourceMap: false });
  } catch (e) {
    return { ok: false, error: `TypeScript error: ${(e as Error).message}` };
  }
  const importError = checkImports(code);
  if (importError) return { ok: false, error: importError };
  if (!/Deno\.serve\s*\(|export\s+default\b/.test(code)) {
    return { ok: false, error: 'No handler found: call Deno.serve(async (req) => …) or export default a function.' };
  }
  // Syntax check with Node itself (doesn't run the code).
  const file = join(tmpdir(), `hse-fn-check-${randomBytes(6).toString('hex')}.mjs`);
  try {
    await writeFile(file, code, { mode: 0o600 });
    const error = await new Promise<string | null>((resolve) => {
      execFile(process.execPath, ['--check', file], { timeout: 10_000 }, (err, _o, stderr) => {
        if (!err) return resolve(null);
        const msg = String(stderr || err.message)
          .split('\n')
          .filter((l) => l.trim() && !l.startsWith('Node.js v') && !/^\s+at /.test(l))
          .map((l) => l.replaceAll(file, 'index.ts'))
          .slice(0, 6)
          .join('\n');
        resolve(msg || 'Syntax error');
      });
    });
    return error ? { ok: false, error } : { ok: true, code };
  } finally {
    await rm(file, { force: true });
  }
}

// ---------------------------------------------------------------- publish to the volume
let chain: Promise<unknown> = Promise.resolve();

/** Rebuilds the functions volume from the database (serialized; safe to call often). */
export function publish(): Promise<void> {
  const run = chain.then(doPublish, doPublish);
  chain = run.catch(() => {});
  return run;
}

async function doPublish(): Promise<void> {
  const dir = config.functionsDir;
  await mkdir(dir, { recursive: true });
  const { rows: fns } = await pool.query<{
    name: string; access: string; timeout_s: number; memory_mb: number; service_key: boolean; version: number; compiled: string;
  }>(
    `SELECT f.name, f.access, f.timeout_s, f.memory_mb, f.service_key, v.version, v.compiled
     FROM hse_dashboard.functions f
     JOIN hse_dashboard.function_versions v ON v.name = f.name AND v.version = f.active_version`,
  );
  const { rows: secrets } = await pool.query<{ name: string; key: string; value_enc: string }>(
    'SELECT name, key, value_enc FROM hse_dashboard.function_secrets',
  );

  const manifest: Record<string, unknown> = {};
  for (const f of fns) {
    const vdir = join(dir, f.name, String(f.version));
    await mkdir(vdir, { recursive: true, mode: 0o755 });
    await writeFile(join(vdir, 'index.mjs.tmp'), f.compiled, { mode: 0o644 });
    await rename(join(vdir, 'index.mjs.tmp'), join(vdir, 'index.mjs'));
    const own = Object.fromEntries(secrets.filter((s) => s.name === f.name).map((s) => [s.key, decrypt(s.value_enc)]));
    manifest[f.name] = {
      version: f.version,
      access: f.access,
      timeout_s: f.timeout_s,
      memory_mb: f.memory_mb,
      service_key: f.service_key,
      secrets: Object.keys(own).length ? encrypt(JSON.stringify(own)) : null,
    };
  }
  const tmp = join(dir, 'manifest.json.tmp');
  await writeFile(tmp, JSON.stringify({ updated_at: new Date().toISOString(), functions: manifest }), { mode: 0o644 });
  await rename(tmp, join(dir, 'manifest.json'));

  // Remove code that is no longer deployed (old versions, deleted functions).
  const live = new Map(fns.map((f) => [f.name, String(f.version)]));
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_')) continue; // _envs: the other project environments
    const keep = live.get(entry.name);
    if (!keep) {
      await rm(join(dir, entry.name), { recursive: true, force: true });
      continue;
    }
    for (const v of await readdir(join(dir, entry.name))) {
      if (v !== keep) await rm(join(dir, entry.name, v), { recursive: true, force: true });
    }
  }
}
