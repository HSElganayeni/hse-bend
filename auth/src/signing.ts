// Access tokens are signed with an ES256 key pair (public keys at /.well-known/jwks.json), so apps and
// services can check a token without knowing any secret, and the key can be rotated without signing
// everyone out. API keys (anon / service_role) stay HS256 with the environment's secret, as before.
//   - first use: a key is made; it is published PUBLISH_FIRST_S seconds before it signs
//     (until then tokens are signed HS256 as before, and those keep working)
//   - rotate: a new key is made the same way; the old one stops signing when the new one starts and
//     stays published until its last tokens have expired, then it is removed
//   - key reset (dashboard): the key version goes up, every older key is dropped
import { randomBytes } from 'node:crypto';
import { exportJWK, generateKeyPair, importJWK, type CryptoKey, type JWK } from 'jose';
import { config } from './config.js';
import { pool } from './db.js';
import { env } from './env.js';
import { signingKidPrefix } from './envkeys.js';
import { decryptSecret, encryptSecret } from './crypto.js';

/** How long a new key is published before it signs: the REST service looks for new keys every 15 s. */
export const PUBLISH_FIRST_S = 45;

interface KeyRow {
  kid: string;
  public_jwk: JWK;
  private_jwk_enc: string;
  created_at: Date;
  active_from: Date;
  retired_at: Date | null;
}

const prefix = () => signingKidPrefix(env());
const cacheKey = () => `${env().id}:${env().keyVersion}`;
const cache = new Map<string, { at: number; rows: KeyRow[] }>();
const forget = () => cache.delete(cacheKey());
const privateKeys = new Map<string, CryptoKey>();
const publicKeys = new Map<string, CryptoKey>();

async function rows(fresh = false): Promise<KeyRow[]> {
  const c = cache.get(cacheKey());
  if (c && !fresh && Date.now() - c.at < 15_000) return c.rows;
  // keys from before a key reset or of another environment (imported copy), and old keys whose tokens have all expired, go away
  await pool.query(
    `DELETE FROM auth.signing_keys WHERE left(kid, length($1)) <> $1 OR retired_at < now() - make_interval(secs => $2)`,
    [prefix(), config.jwtExpiry + 300],
  );
  const r = (await pool.query<KeyRow>('SELECT * FROM auth.signing_keys ORDER BY active_from')).rows;
  cache.set(cacheKey(), { at: Date.now(), rows: r });
  return r;
}

/** Makes a new key pair. rotate: the key that signs now stops when the new one starts. */
async function addKey(rotate: boolean): Promise<string> {
  const { publicKey, privateKey } = await generateKeyPair('ES256', { extractable: true });
  const kid = prefix() + randomBytes(9).toString('base64url');
  const pub = { ...(await exportJWK(publicKey)), kid, alg: 'ES256', use: 'sig' };
  const priv = { ...(await exportJWK(privateKey)), kid, alg: 'ES256' };
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SELECT pg_advisory_xact_lock(727002)'); // one at a time (two first requests at once)
    if (!rotate) {
      const { rows: any } = await c.query('SELECT 1 FROM auth.signing_keys WHERE left(kid, length($1)) = $1 LIMIT 1', [prefix()]);
      if (any.length) {
        await c.query('ROLLBACK');
        return '';
      }
    }
    const { rows: ins } = await c.query<{ active_from: Date }>(
      `INSERT INTO auth.signing_keys (kid, public_jwk, private_jwk_enc, active_from)
       VALUES ($1, $2, $3, now() + make_interval(secs => $4)) RETURNING active_from`,
      [kid, JSON.stringify(pub), encryptSecret(JSON.stringify(priv)), PUBLISH_FIRST_S],
    );
    if (rotate)
      await c.query('UPDATE auth.signing_keys SET retired_at = $2 WHERE retired_at IS NULL AND kid <> $1', [kid, ins[0]!.active_from]);
    await c.query('COMMIT');
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
  forget();
  return kid;
}

const signsNow = (k: KeyRow, now: number) => k.active_from.getTime() <= now && (!k.retired_at || k.retired_at.getTime() > now);

/** The key that signs now, or null (none ready yet: HS256 as before). Makes the first key on first use. */
export async function signingKey(): Promise<{ kid: string; key: CryptoKey } | null> {
  let r = await rows();
  if (!r.length) {
    await addKey(false);
    r = await rows(true);
  }
  const now = Date.now();
  const k = r.filter((x) => signsNow(x, now)).at(-1);
  if (!k) return null;
  let key = privateKeys.get(k.kid);
  if (!key) {
    try {
      key = (await importJWK(JSON.parse(decryptSecret(k.private_jwk_enc)), 'ES256')) as CryptoKey;
    } catch {
      // can't be read here (e.g. a project imported from another server): replace it
      await pool.query('DELETE FROM auth.signing_keys WHERE kid = $1', [k.kid]);
      forget();
      await addKey(false);
      return null;
    }
    privateKeys.set(k.kid, key);
  }
  return { kid: k.kid, key };
}

/** Public key for a token's kid (refreshes once when it's not known yet). */
export async function publicKey(kid: unknown): Promise<CryptoKey> {
  if (typeof kid !== 'string' || !kid.startsWith(prefix())) throw new Error('unknown key');
  let k = (await rows()).find((x) => x.kid === kid) ?? (await rows(true)).find((x) => x.kid === kid);
  if (!k) throw new Error('unknown key');
  let key = publicKeys.get(kid);
  if (!key) publicKeys.set(kid, (key = (await importJWK(k.public_jwk, 'ES256')) as CryptoKey));
  return key;
}

/** What /.well-known/jwks.json shows: every published public key (signing, next, and old ones). */
export async function jwks(): Promise<{ keys: JWK[] }> {
  let r = await rows();
  if (!r.length) {
    await addKey(false);
    r = await rows(true);
  }
  return { keys: r.map((k) => k.public_jwk) };
}

/** For the dashboard: the keys and what each one does now. */
export async function keyList() {
  const now = Date.now();
  return (await rows(true)).map((k) => ({
    kid: k.kid,
    created_at: k.created_at,
    active_from: k.active_from,
    retired_at: k.retired_at,
    status: signsNow(k, now) ? 'signing' : k.active_from.getTime() > now ? 'next' : 'old',
  }));
}

/** Dashboard → Rotate: a new key signs in PUBLISH_FIRST_S seconds; the old one is kept until its tokens expire. */
export async function rotate() {
  await addKey(true);
  return keyList();
}
