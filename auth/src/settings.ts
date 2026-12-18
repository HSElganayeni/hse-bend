// Settings managed from the dashboard (auth.settings), with .env values as defaults.
// Secret fields are stored encrypted and never returned to the dashboard.
import { config } from './config.js';
import { pool } from './db.js';
import { env } from './env.js';
import { decryptSecret, encryptSecret } from './crypto.js';
import { DEFAULT_TEMPLATES, type TemplateKind } from './templates.js';
import type { CaptchaSettings } from './captcha.js';

export interface GeneralSettings {
  site_url: string;
  redirect_urls: string[];
  require_email_confirm: boolean;
  disable_signup: boolean;
  min_password_length: number;
  otp_expiry_minutes: number;
  /** email change: confirm from both the old and the new address (Supabase default) */
  secure_email_change: boolean;
}
export interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string; // secret
  from: string;
  from_name: string;
}
export interface GoogleSettings {
  enabled: boolean;
  client_ids: string[]; // first = web client; others = iOS / Android client IDs
  client_secret: string; // secret (web client)
}
export interface AppleSettings {
  enabled: boolean;
  services_id: string; // web sign-in (Services ID)
  bundle_ids: string[]; // native iOS app bundle IDs
  team_id: string;
  key_id: string;
  private_key: string; // secret (.p8 contents)
}
export type Templates = Record<TemplateKind, { subject: string; html: string }>;

export interface Settings {
  general: GeneralSettings;
  smtp: SmtpSettings;
  google: GoogleSettings;
  apple: AppleSettings;
  templates: Templates;
  captcha: CaptchaSettings;
}
type Section = keyof Settings;

const SECRET_FIELDS: Partial<Record<Section, string[]>> = {
  smtp: ['pass'],
  google: ['client_secret'],
  apple: ['private_key'],
  captcha: ['secret'],
};

function defaults(): Settings {
  return {
    general: {
      site_url: config.siteUrl,
      redirect_urls: config.additionalRedirectUrls,
      require_email_confirm: config.requireEmailConfirm,
      disable_signup: config.disableSignup,
      min_password_length: config.minPasswordLength,
      otp_expiry_minutes: 15,
      secure_email_change: true,
    },
    smtp: {
      host: config.mailer.mode === 'smtp' ? config.mailer.host : '',
      port: config.mailer.port,
      secure: config.mailer.secure,
      user: config.mailer.user,
      pass: config.mailer.pass,
      from: config.mailer.from,
      from_name: '',
    },
    google: { enabled: false, client_ids: [], client_secret: '' },
    apple: { enabled: false, services_id: '', bundle_ids: [], team_id: '', key_id: '', private_key: '' },
    templates: structuredClone(DEFAULT_TEMPLATES),
    captcha: { provider: 'off', site_key: '', secret: '', altcha_difficulty: 50_000 },
  };
}

// one cache per project environment
const caches = new Map<string, { at: number; value: Settings }>();

/** Current settings (cached for 5 seconds). */
export async function getSettings(): Promise<Settings> {
  const cache = caches.get(env().id);
  if (cache && Date.now() - cache.at < 5_000) return cache.value;
  const s = defaults();
  const { rows } = await pool.query<{ key: Section; value: Record<string, unknown> }>('SELECT key, value FROM auth.settings');
  for (const row of rows) {
    if (!(row.key in s)) continue;
    const merged: Record<string, unknown> = { ...(s[row.key] as unknown as Record<string, unknown>), ...row.value };
    for (const f of SECRET_FIELDS[row.key] ?? []) {
      const v = row.value[f];
      if (typeof v === 'string' && v) {
        try {
          merged[f] = decryptSecret(v);
        } catch {
          merged[f] = '';
        }
      }
    }
    if (row.key === 'templates') {
      for (const k of Object.keys(DEFAULT_TEMPLATES) as TemplateKind[]) {
        merged[k] = { ...DEFAULT_TEMPLATES[k], ...((row.value[k] as object) ?? {}) };
      }
    }
    (s as unknown as Record<string, unknown>)[row.key] = merged;
  }
  caches.set(env().id, { at: Date.now(), value: s });
  return s;
}

/** Settings safe to show in the dashboard: secrets replaced by "is it set?" flags. */
export async function getPublicSettings() {
  const s = await getSettings();
  const out = structuredClone(s) as unknown as Record<string, Record<string, unknown>>;
  for (const [section, fields] of Object.entries(SECRET_FIELDS)) {
    for (const f of fields ?? []) {
      out[section]![`${f}_set`] = !!(s as unknown as Record<string, Record<string, unknown>>)[section]![f];
      delete out[section]![f];
    }
  }
  return out;
}

/** Saves one section. For secret fields, an empty / missing value keeps the current secret. */
export async function saveSection(section: Section, value: Record<string, unknown>): Promise<void> {
  const { rows } = await pool.query<{ value: Record<string, unknown> }>('SELECT value FROM auth.settings WHERE key = $1', [section]);
  const current = rows[0]?.value ?? {};
  const next: Record<string, unknown> = { ...value };
  for (const f of SECRET_FIELDS[section] ?? []) {
    const v = value[f];
    if (typeof v === 'string' && v.length) next[f] = encryptSecret(v);
    else if (v === null) delete next[f]; // explicit null = remove secret
    else if (current[f]) next[f] = current[f];
    else delete next[f];
  }
  await pool.query(
    `INSERT INTO auth.settings (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [section, JSON.stringify(next)],
  );
  caches.delete(env().id);
}

/** Redirects only to the site URL or explicitly allowed URLs (prevents open redirects). */
export async function safeRedirect(requested: string | undefined): Promise<string | null> {
  const g = (await getSettings()).general;
  const site = g.site_url.replace(/\/$/, '');
  if (!requested) return site;
  let url: URL;
  try {
    url = new URL(requested);
  } catch {
    return null;
  }
  // Custom app schemes (e.g. myapp://login-callback) are allowed only if listed exactly.
  const target = `${url.protocol}//${url.host}${url.pathname}`.replace(/\/$/, '');
  const allowed = [site, ...g.redirect_urls.map((u) => u.replace(/\/$/, ''))];
  const ok = allowed.some((a) => {
    // "https://site/**" = that site and anything under it. Compare whole path segments, so
    // "https://site.evil.com" or "https://site-evil.com" never match "https://site".
    if (a.endsWith('/**')) {
      const base = a.slice(0, -3);
      return target === base || target.startsWith(`${base}/`);
    }
    return target === a || ((url.protocol === 'https:' || url.protocol === 'http:') && target.startsWith(`${a}/`));
  });
  return ok ? url.toString() : null;
}
