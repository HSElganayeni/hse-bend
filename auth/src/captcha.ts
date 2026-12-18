// Spam protection for sign-up, sign-in, email codes and password reset (like Supabase's CAPTCHA).
// Apps send the token the same way as with Supabase: body.gotrue_meta_security.captcha_token
// (supabase-js: options.captchaToken). Off by default; turned on in the dashboard.
//
// Providers:
//   altcha     open source proof-of-work, runs entirely on this server (no outside company).
//              The app gets a challenge from GET /auth/v1/captcha/challenge, its browser/phone
//              solves it (a fraction of a second), and sends the solution as the captcha token.
//   turnstile  Cloudflare Turnstile (token checked with Cloudflare).
//   hcaptcha   hCaptcha (token checked with hCaptcha).
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { config } from './config.js';
import { env, perEnv } from './env.js';
import { AuthError } from './errors.js';
import { cacheReady, valkey } from './ratelimit.js';
import { getSettings } from './settings.js';

export type CaptchaProvider = 'off' | 'altcha' | 'turnstile' | 'hcaptcha';
export interface CaptchaSettings {
  provider: CaptchaProvider;
  site_key: string; // turnstile / hcaptcha (public, used by the app)
  secret: string; // turnstile / hcaptcha (secret)
  altcha_difficulty: number; // largest number the solver may have to try (higher = slower for bots)
}

export const captchaFailed = (why: string) => new AuthError(400, 'captcha_failed', `captcha protection: request disallowed (${why})`);

const altchaKey = () => perEnv('altcha', (e) => createHash('sha256').update(`hse-altcha:${e.dataSecret}`).digest());
const CHALLENGE_TTL_S = 10 * 60;

/** A new ALTCHA challenge (the format the open-source ALTCHA widget expects). */
export function altchaChallenge(difficulty: number) {
  const expires = Math.floor(Date.now() / 1000) + CHALLENGE_TTL_S;
  const salt = `${randomBytes(12).toString('hex')}?expires=${expires}`;
  const number = randomInt(0, Math.max(1, difficulty));
  const challenge = createHash('sha256').update(salt + number).digest('hex');
  const signature = createHmac('sha256', altchaKey()).update(challenge).digest('hex');
  return { algorithm: 'SHA-256', challenge, maxnumber: difficulty, salt, signature };
}

// Each solved challenge works once (stored until it expires).
const usedMem = new Map<string, number>();
setInterval(() => {
  const now = Date.now();
  for (const [k, exp] of usedMem) if (exp <= now) usedMem.delete(k);
}, 60_000).unref();

async function useOnce(id: string, ttlS: number): Promise<boolean> {
  if (cacheReady()) {
    try {
      return (await valkey!.set(`hse:altcha:${env().id}:${id}`, '1', 'EX', ttlS, 'NX')) === 'OK';
    } catch {
      /* memory fallback */
    }
  }
  if (usedMem.has(id)) return false;
  usedMem.set(id, Date.now() + ttlS * 1000);
  return true;
}

function eq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

async function verifyAltcha(token: string): Promise<string | null> {
  let p: { algorithm?: unknown; challenge?: unknown; number?: unknown; salt?: unknown; signature?: unknown };
  try {
    p = JSON.parse(Buffer.from(token, 'base64').toString('utf8'));
  } catch {
    return 'invalid token';
  }
  if (p.algorithm !== 'SHA-256' || typeof p.challenge !== 'string' || typeof p.salt !== 'string' || typeof p.signature !== 'string') return 'invalid token';
  if (typeof p.number !== 'number' || !Number.isInteger(p.number) || p.number < 0) return 'invalid token';
  if (p.salt.length > 200 || p.challenge.length !== 64 || p.signature.length !== 64) return 'invalid token';
  const expected = createHmac('sha256', altchaKey()).update(p.challenge).digest('hex');
  if (!eq(expected, p.signature)) return 'invalid signature';
  const expires = Number(new URLSearchParams(p.salt.split('?')[1] ?? '').get('expires'));
  const left = expires - Math.floor(Date.now() / 1000);
  if (!Number.isFinite(expires) || left <= 0) return 'challenge expired';
  if (!eq(createHash('sha256').update(p.salt + p.number).digest('hex'), p.challenge)) return 'wrong solution';
  if (!(await useOnce(p.challenge, left + 5))) return 'already used';
  return null;
}

const VERIFY_URL = {
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
  hcaptcha: 'https://api.hcaptcha.com/siteverify',
} as const;

async function verifyRemote(provider: "turnstile" | "hcaptcha", secret: string, token: string, ip: string | null): Promise<string | null> {
  if (!secret) return 'not configured';
  const form = new URLSearchParams({ secret, response: token });
  if (ip) form.set('remoteip', ip);
  try {
    const r = await fetch(VERIFY_URL[provider], { method: 'POST', body: form, signal: AbortSignal.timeout(8_000) });
    const j = (await r.json()) as { success?: boolean };
    return j.success === true ? null : 'not verified';
  } catch {
    return 'provider unreachable';
  }
}

/** The token an app sent (Supabase's location), or null. */
export function captchaTokenOf(body: Record<string, unknown>): string | null {
  const meta = body.gotrue_meta_security as { captcha_token?: unknown } | undefined;
  const t = meta?.captcha_token;
  return typeof t === 'string' && t.length > 0 && t.length <= 8_000 ? t : null;
}

/** Throws captcha_failed when protection is on and the request has no valid token. */
export async function requireCaptcha(body: Record<string, unknown>, ip: string | null): Promise<void> {
  const c = (await getSettings()).captcha;
  if (c.provider === 'off') return;
  const token = captchaTokenOf(body);
  if (!token) throw captchaFailed('no captcha token');
  const why = c.provider === 'altcha' ? await verifyAltcha(token) : await verifyRemote(c.provider, c.secret, token, ip);
  if (why) throw captchaFailed(why);
}
