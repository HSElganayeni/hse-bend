// Apple Push Notification service: HTTP/2 + a JWT signed with the .p8 key (ES256).
import { createHash, createPrivateKey, sign } from 'node:crypto';
import type { Settings } from '../settings.js';
import { call, networkError, transient, type Result } from './http.js';

let tokenCache: { key: string; jwt: string; at: number } | null = null;

function providerToken(a: NonNullable<Settings['apns']>): string {
  // A replaced key must never reuse a token signed with the old one.
  const key = createHash('sha256').update(`${a.keyId}|${a.teamId}|${a.p8}`).digest('hex');
  // Apple wants a new token at most every 20 min and at least every 60 min.
  if (tokenCache && tokenCache.key === key && Date.now() - tokenCache.at < 40 * 60_000) return tokenCache.jwt;
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${b64({ alg: 'ES256', kid: a.keyId })}.${b64({ iss: a.teamId, iat: Math.floor(Date.now() / 1000) })}`;
  const sig = sign('sha256', Buffer.from(body), { key: createPrivateKey(a.p8), dsaEncoding: 'ieee-p1363' });
  tokenCache = { key, jwt: `${body}.${sig.toString('base64url')}`, at: Date.now() };
  return tokenCache.jwt;
}

const DEAD = new Set(['BadDeviceToken', 'Unregistered', 'DeviceTokenNotForTopic', 'ExpiredToken']);

export async function sendApns(
  s: Settings,
  token: string,
  msg: { title: string; body: string; data: Record<string, unknown> },
): Promise<Result> {
  const a = s.apns;
  if (!a) return { kind: 'failed', error: 'Apple push is not set up (Messaging → Push)' };
  if (!/^[0-9a-fA-F]{32,200}$/.test(token)) return { kind: 'failed', error: 'Not an Apple device token', deadToken: true };
  let jwt: string;
  try {
    jwt = providerToken(a);
  } catch {
    return { kind: 'failed', error: 'The Apple .p8 key could not be read' };
  }
  const base = s.dev.apns ?? (a.sandbox ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com');
  const { hse_message_id, ...custom } = msg.data;
  const payload = { aps: { alert: { title: msg.title, body: msg.body }, sound: 'default' }, ...custom, hse_message_id };
  try {
    const r = await call(`${base}/3/device/${token}`, {
      headers: {
        authorization: `bearer ${jwt}`,
        'apns-topic': a.bundleId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (r.status === 200) return { kind: 'sent', providerId: r.headers['apns-id'] };
    const reason = String(r.json?.reason ?? `HTTP ${r.status}`);
    if (r.status === 410 || DEAD.has(reason)) return { kind: 'failed', error: `Apple: ${reason}`, deadToken: true };
    if (reason === 'ExpiredProviderToken') tokenCache = null;
    if (transient(r.status) || reason === 'ExpiredProviderToken') return { kind: 'retry', error: `Apple: ${reason}` };
    if (r.status === 403) return { kind: 'failed', error: `Apple refused the key (${reason}): check Key ID, Team ID and the .p8 file` };
    return { kind: 'failed', error: `Apple: ${reason}` };
  } catch (e) {
    return networkError(e);
  }
}
