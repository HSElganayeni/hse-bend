// Rate limiter: shared counters in Valkey (so limits survive restarts and work across
// several auth instances). Falls back to in-memory counters if Valkey is unavailable.
import { createHash } from 'node:crypto';
import { Redis } from 'ioredis';
import { config } from './config.js';
import { projects } from './db.js';

export const valkey = config.valkeyUrl
  ? new Redis(config.valkeyUrl, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 3_000,
      retryStrategy: (n) => Math.min(n * 500, 5_000),
    })
  : null;
valkey?.on('error', () => {}); // reconnects automatically; memory fallback meanwhile

export function cacheReady(): boolean {
  return valkey?.status === 'ready';
}

// Keys can contain emails → store only a hash in Valkey (no personal data in the cache).
// Each project environment counts separately (the first project keeps its old keys).
const scoped = (key: string) => {
  const e = projects.maybe();
  return e && !e.isDefault ? `${e.id}:${key}` : key;
};
const hashKey = (name: string, key: string) =>
  `hse:rl:${name}:${createHash('sha256').update(scoped(key)).digest('hex').slice(0, 32)}`;

export class Limiter {
  private mem = new Map<string, { n: number; reset: number }>();

  constructor(private name: string, private max: number, private windowMs: number) {
    setInterval(() => this.sweep(), 60_000).unref();
  }

  /** Counts a hit. Returns false when the limit is exceeded. */
  async hit(key: string): Promise<boolean> {
    if (cacheReady()) {
      try {
        const k = hashKey(this.name, key);
        const res = await valkey!.multi().incr(k).pexpire(k, this.windowMs, 'NX').exec();
        const n = Number(res?.[0]?.[1] ?? 0);
        return n <= this.max;
      } catch {
        /* fall through to memory */
      }
    }
    return this.memHit(key);
  }

  /** Checks without counting. */
  async blocked(key: string): Promise<boolean> {
    if (cacheReady()) {
      try {
        const v = await valkey!.get(hashKey(this.name, key));
        return Number(v ?? 0) >= this.max;
      } catch {
        /* fall through */
      }
    }
    const e = this.mem.get(key);
    return !!e && e.reset > Date.now() && e.n >= this.max;
  }

  async clear(key: string): Promise<void> {
    this.mem.delete(key);
    if (cacheReady()) await valkey!.del(hashKey(this.name, key)).catch(() => {});
  }

  private memHit(key: string): boolean {
    const now = Date.now();
    let e = this.mem.get(key);
    if (!e || e.reset <= now) {
      e = { n: 0, reset: now + this.windowMs };
      this.mem.set(key, e);
    }
    e.n++;
    return e.n <= this.max;
  }

  private sweep(): void {
    const now = Date.now();
    for (const [k, e] of this.mem) if (e.reset <= now) this.mem.delete(k);
  }
}

const MIN = 60_000;

export const limits = {
  signupPerIp: new Limiter('signup_ip', 5, 60 * MIN),
  loginPerIp: new Limiter('login_ip', 30, 15 * MIN),
  loginFailPerEmail: new Limiter('login_fail', 5, 15 * MIN), // lockout after 5 wrong passwords
  refreshPerIp: new Limiter('refresh_ip', 120, 15 * MIN),
  emailPerAddress: new Limiter('email_addr', 3, 60 * MIN), // confirmation / recovery emails
  emailPerIp: new Limiter('email_ip', 10, 60 * MIN),
  emailChangePerUser: new Limiter('email_change_user', 10, 60 * MIN), // signed-in users; refusals count too
  emailChangePerIp: new Limiter('email_change_ip', 30, 60 * MIN),
  verifyPerIp: new Limiter('verify_ip', 30, 15 * MIN),
  verifyPerEmail: new Limiter('verify_email', 10, 15 * MIN), // wrong 6-digit codes per email
  otpCooldown: new Limiter('otp_cooldown', 1, 1 * MIN), // one code email per address per minute
  oauthPerIp: new Limiter('oauth_ip', 30, 15 * MIN),
  mfaChallenge: new Limiter('mfa_challenge', 5, 15 * MIN),
  mfaVerify: new Limiter('mfa_verify', 10, 15 * MIN),
  mfaTotpChallenge: new Limiter('mfa_totp_challenge', 30, 15 * MIN), // nothing is sent; just keeps the table small
  captchaPerIp: new Limiter('captcha_ip', 60, 15 * MIN),
};
