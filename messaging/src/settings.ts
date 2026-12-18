import { config } from './config.js';
import { decrypt } from './crypto.js';
import { pool, projects } from './db.js';

export interface Settings {
  apns: { keyId: string; teamId: string; bundleId: string; sandbox: boolean; p8: string } | null;
  fcm: { projectId: string; clientEmail: string; privateKey: string; tokenUri: string } | null;
  minimal: { on: boolean; title: string; body: string };
  whatsapp: { phoneNumberId: string; version: string; token: string } | null;
  /** delivery-status webhook (Meta calls us): app secret signs each call; verify token for the address check */
  waHook: { appSecret: string | null; verifyToken: string | null; phoneNumberId: string | null };
  dev: { apns?: string; fcm?: string; fcmToken?: string; whatsapp?: string };
}

const caches = new Map<string, { at: number; s: Settings }>(); // per project environment

const safeDecrypt = (v: string | null) => {
  if (!v) return null;
  try {
    return decrypt(v);
  } catch {
    console.error('messaging: a saved secret could not be decrypted (was JWT_SECRET changed?)');
    return null;
  }
};

export async function getSettings(): Promise<Settings> {
  const cache = caches.get(projects.current().id);
  if (cache && Date.now() - cache.at < 5000) return cache.s;
  const r = (await pool.query('SELECT * FROM messaging.settings LIMIT 1')).rows[0] ?? {};
  const p8 = safeDecrypt(r.apns_p8_enc);
  const sa = safeDecrypt(r.fcm_sa_enc);
  let fcm: Settings['fcm'] = null;
  if (sa) {
    try {
      const j = JSON.parse(sa);
      fcm = {
        projectId: j.project_id,
        clientEmail: j.client_email,
        privateKey: j.private_key,
        tokenUri: j.token_uri || 'https://oauth2.googleapis.com/token',
      };
    } catch {
      fcm = null;
    }
  }
  const waToken = safeDecrypt(r.wa_token_enc);
  // Stand-in providers: tests only, never in production, and only at the allowed address.
  const dev: Settings['dev'] = {};
  if (!config.production && r.dev_endpoints && typeof r.dev_endpoints === 'object') {
    for (const k of ['apns', 'fcm', 'fcmToken', 'whatsapp'] as const) {
      const v = r.dev_endpoints[k];
      if (typeof v === 'string' && v.startsWith(config.devEndpointPrefix)) dev[k] = v.replace(/\/$/, '');
    }
  }
  const s: Settings = {
    apns:
      p8 && r.apns_key_id && r.apns_team_id && r.apns_bundle_id
        ? { keyId: r.apns_key_id, teamId: r.apns_team_id, bundleId: r.apns_bundle_id, sandbox: !!r.apns_sandbox, p8 }
        : null,
    fcm,
    minimal: { on: !!r.push_minimal, title: r.minimal_title ?? 'New update', body: r.minimal_body ?? '' },
    whatsapp:
      waToken && r.wa_phone_number_id ? { phoneNumberId: r.wa_phone_number_id, version: r.wa_api_version || 'v25.0', token: waToken } : null,
    waHook: { appSecret: safeDecrypt(r.wa_app_secret_enc ?? null), verifyToken: r.wa_verify_token ?? null, phoneNumberId: r.wa_phone_number_id ?? null },
    dev,
  };
  caches.set(projects.current().id, { at: Date.now(), s });
  return s;
}
