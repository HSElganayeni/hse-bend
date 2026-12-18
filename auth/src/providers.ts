// Google and Apple sign-in: web redirect (authorization code) and native ID tokens.
import { SignJWT, createRemoteJWKSet, importPKCS8, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { config } from './config.js';
import { apiUrl } from './env.js';
import { E } from './errors.js';
import { getSettings, type AppleSettings, type GoogleSettings } from './settings.js';

export type Provider = 'google' | 'apple';
export const PROVIDERS: Provider[] = ['google', 'apple'];

export interface ProviderUser {
  sub: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  picture: string | null;
  nonce: string | null;
  raw: Record<string, unknown>;
}

const META = {
  google: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    jwks: 'https://www.googleapis.com/oauth2/v3/certs',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
  },
  apple: {
    authorize: 'https://appleid.apple.com/auth/authorize',
    token: 'https://appleid.apple.com/auth/token',
    jwks: 'https://appleid.apple.com/auth/keys',
    issuers: ['https://appleid.apple.com'],
  },
} as const;

const jwks: Record<Provider, JWTVerifyGetKey> = {
  google: createRemoteJWKSet(new URL(META.google.jwks)),
  apple: createRemoteJWKSet(new URL(META.apple.jwks)),
};

/** For automated tests only: swap the key source of a provider. */
export function _setJwksForTests(p: Provider, getter: JWTVerifyGetKey): void {
  jwks[p] = getter;
}

export const callbackUrl = () => `${apiUrl()}/auth/v1/callback`;

export async function providerSettings(p: Provider): Promise<GoogleSettings | AppleSettings> {
  const s = await getSettings();
  const ps = p === 'google' ? s.google : s.apple;
  if (!ps.enabled) throw E.providerDisabled(p);
  return ps;
}

/** Audiences accepted in ID tokens (web client + native app IDs). */
function audiences(p: Provider, s: GoogleSettings | AppleSettings): string[] {
  if (p === 'google') return (s as GoogleSettings).client_ids.filter(Boolean);
  const a = s as AppleSettings;
  return [a.services_id, ...a.bundle_ids].filter(Boolean);
}

/** Verifies a provider ID token: signature (provider keys), issuer, audience, expiry. */
export async function verifyIdToken(p: Provider, idToken: string): Promise<ProviderUser> {
  const s = await providerSettings(p);
  const aud = audiences(p, s);
  if (!aud.length) throw E.providerDisabled(p);
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(idToken, jwks[p], {
      issuer: [...META[p].issuers],
      audience: aud,
      algorithms: ['RS256', 'ES256'],
      clockTolerance: 30,
    }));
  } catch {
    throw E.badIdToken();
  }
  const ev = payload.email_verified;
  return {
    sub: String(payload.sub ?? ''),
    email: typeof payload.email === 'string' ? payload.email.toLowerCase() : null,
    emailVerified: ev === true || ev === 'true',
    name: typeof payload.name === 'string' ? payload.name : null,
    picture: typeof payload.picture === 'string' ? payload.picture : null,
    nonce: typeof payload.nonce === 'string' ? payload.nonce : null,
    raw: payload,
  };
}

/** URL of the provider's sign-in page (web flow). */
export async function authorizeUrl(p: Provider, state: string, scopes?: string): Promise<string> {
  const s = await providerSettings(p);
  const u = new URL(META[p].authorize);
  u.searchParams.set('redirect_uri', callbackUrl());
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('state', state);
  if (p === 'google') {
    const g = s as GoogleSettings;
    if (!g.client_ids[0] || !g.client_secret) throw E.providerDisabled(p);
    u.searchParams.set('client_id', g.client_ids[0]);
    u.searchParams.set('scope', ['openid', 'email', 'profile', ...(scopes ? scopes.split(/[ ,]+/) : [])].join(' '));
    u.searchParams.set('prompt', 'select_account');
  } else {
    const a = s as AppleSettings;
    if (!a.services_id || !a.private_key) throw E.providerDisabled(p);
    u.searchParams.set('client_id', a.services_id);
    u.searchParams.set('scope', 'name email');
    u.searchParams.set('response_mode', 'form_post'); // Apple requires POST when asking for name/email
  }
  return u.toString();
}

/** Apple's "client secret" is a short-lived ES256 JWT signed with your .p8 key. */
async function appleClientSecret(a: AppleSettings): Promise<string> {
  const key = await importPKCS8(a.private_key.trim(), 'ES256');
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({})
    .setProtectedHeader({ alg: 'ES256', kid: a.key_id })
    .setIssuer(a.team_id)
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .setAudience('https://appleid.apple.com')
    .setSubject(a.services_id)
    .sign(key);
}

/** Exchanges the code from the provider's redirect for a verified ID token. */
export async function exchangeCode(p: Provider, code: string): Promise<ProviderUser> {
  const s = await providerSettings(p);
  const form = new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: callbackUrl() });
  if (p === 'google') {
    const g = s as GoogleSettings;
    form.set('client_id', g.client_ids[0] ?? '');
    form.set('client_secret', g.client_secret);
  } else {
    const a = s as AppleSettings;
    form.set('client_id', a.services_id);
    form.set('client_secret', await appleClientSecret(a));
  }
  const r = await fetch(META[p].token, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => {
    throw E.providerError(p);
  });
  const data = (await r.json().catch(() => ({}))) as { id_token?: string };
  if (!r.ok || !data.id_token) throw E.providerError(p);
  return verifyIdToken(p, data.id_token);
}
