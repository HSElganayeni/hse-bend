// The parts of a Supabase project that are not in its database: Edge Functions and their secrets, and
// the sign-in settings. Read through Supabase's Management API with an access token the admin makes in
// their Supabase account (kept in memory only, read access only). Everything here is best effort: what
// can't be read or converted goes into the report, and the rest carries on.
import type pg from 'pg';
import { config } from './config.js';
import { envApiKey, type EnvKeyInput } from './envkeys.js';
import { compile, FN_NAME_RE, MAX_SOURCE, RESERVED_SECRET, SECRET_KEY_RE } from './functions-store.js';
import { keysOf, sealBlob } from './transfer.js';

export const SUPABASE_API = 'https://api.supabase.com/v1';

export interface Cloud {
  token: string;
  ref: string;
  /** api.supabase.com, or (for a server on this network, as in the tests) the one that answers instead */
  api: string;
}

/** The project's id: the first part of its URL (abcd.supabase.co) or of the pooler user (postgres.abcd). */
export function projectRefOf(projectUrl: string | undefined, dbUser: string): string | null {
  const fromUrl = /^https:\/\/([a-z0-9]{20})\.supabase\.(?:co|red)$/.exec(projectUrl ?? '')?.[1];
  return fromUrl ?? /^postgres\.([a-z0-9]{20})$/.exec(dbUser)?.[1] ?? null;
}

async function call(c: Cloud, path: string, what: string, accept = 'application/json'): Promise<Response> {
  const r = await fetch(`${c.api}/projects/${c.ref}${path}`, {
    headers: { authorization: `Bearer ${c.token}`, accept },
    redirect: 'manual',
    signal: AbortSignal.timeout(60_000),
  }).catch((e: Error) => {
    throw new Error(`${what}: could not reach Supabase (${e.message})`);
  });
  if (r.status === 401) throw new Error(`${what}: the access token was refused`);
  if (r.status === 403) throw new Error(`${what}: the access token is not allowed to read this (give it read access to ${what.toLowerCase()})`);
  if (r.status === 429) throw new Error(`${what}: Supabase says too many requests: try again in a minute`);
  if (!r.ok) throw new Error(`${what}: Supabase answered ${r.status}`);
  return r;
}
const json = async <T>(c: Cloud, path: string, what: string): Promise<T> => (await (await call(c, path, what)).json()) as T;

interface FnInfo {
  slug: string;
  name?: string;
  status?: string;
  verify_jwt?: boolean;
  entrypoint_path?: string;
}

/** What the token can read: used by the check, so a wrong token stops before anything is created. */
export async function inspectCloud(c: Cloud): Promise<{ functions: number; secrets: number; warnings: string[] }> {
  const warnings: string[] = [];
  const fns = (await json<FnInfo[]>(c, '/functions', 'Edge Functions')).filter((f) => f.status !== 'REMOVED');
  const secrets = await json<{ name: string }[]>(c, '/secrets', 'Edge function secrets').catch((e: Error) => {
    warnings.push(e.message);
    return [];
  });
  await call(c, '/config/auth', 'Auth config').catch((e: Error) => warnings.push(e.message));
  return { functions: fns.length, secrets: secrets.length, warnings };
}

// ---------------------------------------------------------------- Edge Functions
const text = (b: Buffer) => b.toString('utf8');
const isBinary = (b: Buffer) => b.subarray(0, 4000).includes(0) || text(b.subarray(0, 4)) === 'EZBR';
// file:///a/b/index.ts, /a/b/index.ts and a/b/index.ts are the same file
const plain = (p: string) => p.replace(/^file:\/\//, '').replace(/\\/g, '/').replace(/^\/+/, '');
const base = (p: string) => p.replace(/^file:\/\//, '').split('/').filter(Boolean).pop() ?? p;

/** The parts of a multipart answer. A file's path may be in a "Supabase-Path" header, which FormData would lose. */
function parts(bytes: Buffer, type: string): { field: string; path: string; body: string }[] {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(type);
  if (!m) return [];
  const out: { field: string; path: string; body: string }[] = [];
  // latin1 keeps every byte as it is while cutting; each body is read as UTF-8 at the end
  for (const p of `\r\n${bytes.toString('latin1')}`.split(`\r\n--${m[1] ?? m[2]}`).slice(1)) {
    if (p.startsWith('--')) break;
    const at = p.indexOf('\r\n\r\n');
    if (at < 0) continue;
    const head = Buffer.from(p.slice(0, at), 'latin1').toString('utf8');
    const header = (k: string) => new RegExp(`^${k}:[ \\t]*(.*)$`, 'im').exec(head)?.[1]?.trim() ?? '';
    const disposition = header('content-disposition');
    out.push({
      field: /[;\s]name="?([^";]*)"?/i.exec(disposition)?.[1] ?? '',
      path: header('supabase-path') || (/[;\s]filename="?([^";]*)"?/i.exec(disposition)?.[1] ?? ''),
      body: Buffer.from(p.slice(at + 4), 'latin1').toString('utf8'),
    });
  }
  return out;
}

/** A function's source out of whatever Supabase sends (several formats are accepted). */
type Got = { source: string; problem?: string } | { source?: undefined; problem: string };
async function sourceOf(c: Cloud, f: FnInfo): Promise<Got> {
  const r = await call(c, `/functions/${encodeURIComponent(f.slug)}/body`, 'Edge Functions', 'multipart/form-data'); // without this it comes packed (eszip)
  const bytes = Buffer.from(await r.arrayBuffer());
  const type = r.headers.get('content-type') ?? '';
  let entry = plain(f.entrypoint_path ?? 'index.ts');
  const pick = (files: { name: string; body: string }[]): Got => {
    const same = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
    const f1 = files.find((x) => plain(x.name) === entry) ?? files.find((x) => same(plain(x.name), entry)) ?? files.find((x) => base(x.name) === base(entry)) ?? files.find((x) => /^index\.(ts|tsx|js|mjs)$/.test(base(x.name))) ?? (files.length === 1 ? files[0] : undefined);
    if (!f1) return { problem: `could not tell which file is the main one (${files.map((x) => x.name).join(', ')})` };
    const others = files.filter((x) => x !== f1 && /\.(ts|tsx|js|mjs)$/.test(x.name) && !/\.d\.ts$/.test(x.name));
    return others.length ? { source: f1.body, problem: `it uses ${others.length} other file(s) (${others.map((x) => base(x.name)).join(', ')})` } : { source: f1.body };
  };
  if (/multipart\/form-data/i.test(type)) {
    const all = parts(bytes, type);
    try {
      const meta = JSON.parse(all.find((x) => !x.path && x.field === 'metadata')?.body ?? '{}') as { deno2_entrypoint_path?: string; entrypoint_path?: string };
      const main = meta.deno2_entrypoint_path || meta.entrypoint_path;
      if (main) entry = plain(String(main));
    } catch {
      /* the function's own entrypoint_path is used */
    }
    const files = all.filter((x) => x.path).map((x) => ({ name: x.path, body: x.body }));
    return files.length ? pick(files) : { problem: 'Supabase sent no files' };
  }
  if (isBinary(bytes)) return { problem: 'Supabase sent it in a packed format that can only be read by the Supabase tool (supabase functions download)' };
  if (/json/i.test(type)) {
    try {
      const j = JSON.parse(text(bytes)) as { files?: { name?: string; path?: string; content?: string }[] };
      if (Array.isArray(j.files)) return pick(j.files.map((x) => ({ name: x.name ?? x.path ?? 'index.ts', body: String(x.content ?? '') })));
    } catch {
      /* plain text below */
    }
  }
  return { source: text(bytes) };
}

/** Copies the functions (as live versions where they run here, as drafts to fix where they don't) and the secrets. */
export async function copyFunctions(c: Cloud, to: pg.Client, target: EnvKeyInput, warn: (s: string) => void, step: (s: string) => void): Promise<string[]> {
  const fns = (await json<FnInfo[]>(c, '/functions', 'Edge Functions')).filter((f) => f.status !== 'REMOVED');
  const names: string[] = [];
  let live = 0;
  for (const [i, f] of fns.entries()) {
    step(`copying Edge Functions (${i + 1} of ${fns.length})`);
    const name = f.slug.toLowerCase();
    if (!FN_NAME_RE.test(name)) {
      warn(`Edge Function "${f.slug}": the name can't be used here (lowercase letters, digits, - and _).`);
      continue;
    }
    if (names.includes(name)) {
      warn(`Edge Function "${f.slug}" was not copied: another one has the same name in small letters.`);
      continue;
    }
    try {
      const got = await sourceOf(c, f);
      if (got.source === undefined) {
        warn(`Edge Function "${f.slug}" was not copied: ${got.problem}.`);
        continue;
      }
      if (got.source.length > MAX_SOURCE) {
        warn(`Edge Function "${f.slug}" is too large.`);
        continue;
      }
      // verify_jwt on = a valid key or session is needed: "anyone with the app key"; off = public
      const access = f.verify_jwt === false ? 'public' : 'api_key';
      await to.query(`INSERT INTO hse_dashboard.functions (name, access, draft) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING`, [name, access, got.source]);
      names.push(name);
      if (name !== f.slug) warn(`Edge Function "${f.slug}" is named "${name}" here. Your app can keep calling it as before.`);
      const compiled = got.problem ? null : await compile(got.source);
      if (compiled?.ok) {
        await to.query('INSERT INTO hse_dashboard.function_versions (name, version, source, compiled, created_by) VALUES ($1, 1, $2, $3, $4)', [name, got.source, compiled.code, 'import from Supabase']);
        await to.query('UPDATE hse_dashboard.functions SET active_version = 1 WHERE name = $1', [name]);
        live++;
      } else {
        const why = got.problem ?? (compiled && !compiled.ok ? compiled.error : '');
        warn(`Edge Function "${name}" is saved as a draft, not running: ${why.replace(/\s+/g, ' ')} Edit it in Functions and deploy.`);
      }
    } catch (e) {
      warn(`Edge Function "${f.slug}": ${(e as Error).message}`);
    }
  }
  if (live) warn(`${live} Edge Function${live === 1 ? ' runs' : 's run'} here. They call the same way (functions.invoke); check them with your app before trusting them.`);

  // secrets belong to the whole project there, to each function here
  const secrets = await json<{ name: string; value?: string }[]>(c, '/secrets', 'Edge function secrets').catch((e: Error) => {
    warn(e.message);
    return [];
  });
  const key = keysOf(target).functions;
  const missing: string[] = [];
  const unusable: string[] = [];
  let set = 0;
  for (const s of secrets) {
    if (s.name.startsWith('SUPABASE_')) continue; // set by the server
    if (!SECRET_KEY_RE.test(s.name) || RESERVED_SECRET.test(s.name)) {
      unusable.push(s.name);
      continue;
    }
    if (!s.value || /^[a-f0-9]{64}$/i.test(s.value)) {
      missing.push(s.name); // Supabase does not give out the value (only a fingerprint)
      continue;
    }
    for (const n of names) await to.query(`INSERT INTO hse_dashboard.function_secrets (name, key, value_enc) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [n, s.name, sealBlob(key, s.value)]);
    set++;
  }
  if (set) warn(`${set} Edge Function secret${set === 1 ? ' was' : 's were'} copied to every copied function.`);
  if (missing.length) warn(`Type these secrets again in each function's Secrets tab (Supabase keeps their values hidden): ${missing.join(', ')}.`);
  if (unusable.length)
    warn(`Secrets not copied, their names can't be used here (capital letters, digits and _ only, not starting with HSE_, NODE_ or SB_): ${unusable.join(', ')}. Add them with another name and use that name in the function's code.`);
  return names;
}

// ---------------------------------------------------------------- sign-in settings
type Cfg = Record<string, unknown>;
const s = (v: unknown) => (typeof v === 'string' ? v : '');
const masked = (v: unknown) => !s(v) || /^[*•\u2022]+$/.test(s(v));
const split = (v: unknown) => s(v).split(',').map((x) => x.trim()).filter(Boolean);

export async function copySettings(c: Cloud, target: EnvKeyInput, warn: (s: string) => void): Promise<void> {
  const cfg = await json<Cfg>(c, '/config/auth', 'Auth config');
  const key = envApiKey(config.jwtSecret, target, 'service_role');
  const put = async (section: string, body: unknown, what: string) => {
    const r = await fetch(`${config.authUrl}/admin/settings/${section}`, {
      method: 'PUT',
      headers: { apikey: key, authorization: `Bearer ${key}`, 'x-hse-project': target.ref, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) warn(`Sign-in settings (${what}) were not copied: ${String(((await r.json().catch(() => ({}))) as { msg?: string }).msg ?? r.status)}`);
    return r.ok;
  };

  // one address the server refuses would refuse the whole section, sign-up rules included
  const site = /^https?:\/\//.test(s(cfg.site_url)) ? s(cfg.site_url) : 'http://localhost:3000';
  if (site !== s(cfg.site_url)) warn(`Site URL "${s(cfg.site_url)}" can't be used here (it must start with https://): set it in Authentication → Settings.`);
  const usable = (u: string) => u.length <= 500 && URL.canParse(u.replace(/\/\*\*$/, '')) && !u.replace(/\/\*\*$/, '').includes('*');
  const listed = split(cfg.uri_allow_list);
  const redirects = listed.filter(usable).slice(0, 50);
  const left = listed.filter((u) => !redirects.includes(u));
  if (left.length) warn(`Redirect URLs not copied (only a full address, or one ending in /**, works here): ${left.join(', ')}.`);
  await put('general', {
    site_url: site,
    redirect_urls: redirects,
    require_email_confirm: cfg.mailer_autoconfirm !== true,
    disable_signup: cfg.disable_signup === true,
    min_password_length: Math.min(128, Math.max(8, Number(cfg.password_min_length) || 8)),
    otp_expiry_minutes: Math.min(1440, Math.max(1, Math.ceil((Number(cfg.mailer_otp_exp) || 3600) / 60))),
    secure_email_change: true,
  }, 'general');

  if (s(cfg.smtp_host)) {
    const port = Number(cfg.smtp_port) || 587;
    const ok = await put('smtp', {
      host: s(cfg.smtp_host), port, secure: port === 465, user: s(cfg.smtp_user),
      pass: masked(cfg.smtp_pass) ? null : s(cfg.smtp_pass), from: s(cfg.smtp_admin_email), from_name: s(cfg.smtp_sender_name),
    }, 'email server');
    if (ok && masked(cfg.smtp_pass)) warn('Email server: Supabase keeps the password hidden: type it in Authentication → Settings.');
  } else warn('No custom email server in Supabase: set up one here (Authentication → Settings) before real users sign up, or emails go nowhere.');

  if (cfg.external_google_enabled === true || s(cfg.external_google_client_id)) {
    const ids = [...split(cfg.external_google_client_id), ...split(cfg.external_google_additional_client_ids)];
    const ok = await put('google', { enabled: cfg.external_google_enabled === true && ids.length > 0, client_ids: ids, client_secret: masked(cfg.external_google_secret) ? null : s(cfg.external_google_secret) }, 'Google');
    if (ok && masked(cfg.external_google_secret)) warn('Google sign-in: type the client secret again (Authentication → Settings). Apps that sign in with the phone\'s own Google dialog work without it.');
  }
  if (cfg.external_apple_enabled === true || s(cfg.external_apple_client_id)) {
    const ids = split(cfg.external_apple_client_id);
    const bundles = [...ids.slice(1), ...split(cfg.external_apple_additional_client_ids)];
    const ok = await put('apple', {
      enabled: cfg.external_apple_enabled === true && ids.length > 0, services_id: ids[0] ?? '', bundle_ids: bundles, team_id: '', key_id: '', private_key: null,
    }, 'Apple');
    if (ok) warn('Apple sign-in: add the Team ID, Key ID and the .p8 key again (Supabase does not keep them in a form that can be copied).');
  }

  const templates: Record<string, { subject: string; html: string }> = {};
  for (const [here, there] of [['confirmation', 'confirmation'], ['recovery', 'recovery'], ['magic_link', 'magic_link'], ['reauthentication', 'reauthentication'], ['email_change', 'email_change']] as const) {
    const html = s(cfg[`mailer_templates_${there}_content`]);
    if (html.trim()) templates[here] = { subject: s(cfg[`mailer_subjects_${there}`]) || here, html };
  }
  if (Object.keys(templates).length && (await put('templates', templates, 'email texts'))) {
    warn(`Email texts copied (${Object.keys(templates).join(', ')}). Send yourself a test: they were written for Supabase's links.`);
  }

  const other = ['security_captcha_enabled', 'sms_provider', 'hook_custom_access_token_enabled', 'hook_send_email_enabled'].filter((k) => cfg[k] === true || (k === 'sms_provider' && s(cfg[k])));
  if (other.length) warn(`In use at Supabase, not copied: ${other.join(', ')}.`);
  if (cfg.external_phone_enabled === true) warn('Phone (SMS) sign-in is on at Supabase: not available here.');
}
