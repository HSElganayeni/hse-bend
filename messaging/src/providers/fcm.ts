// Firebase Cloud Messaging (HTTP v1): OAuth token from the service account (RS256), then messages:send.
import { createHash, createPrivateKey, sign } from 'node:crypto';
import type { Settings } from '../settings.js';
import { call, networkError, transient, type Result } from './http.js';

let access: { key: string; token: string; exp: number } | null = null;

async function accessToken(f: NonNullable<Settings['fcm']>, tokenUri: string): Promise<string> {
  const key = createHash('sha256').update(`${f.clientEmail}|${tokenUri}|${f.privateKey}`).digest('hex');
  if (access && access.key === key && access.exp > Date.now() + 60_000) return access.token;
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: f.clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: f.tokenUri,
    iat: now,
    exp: now + 3600,
  })}`;
  const sig = sign('sha256', Buffer.from(body), createPrivateKey(f.privateKey)).toString('base64url');
  const r = await call(tokenUri, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${body}.${sig}` }).toString(),
  });
  if (r.status !== 200 || typeof r.json?.access_token !== 'string') {
    const e = new Error(`Google sign-in failed (${r.json?.error_description ?? r.json?.error ?? r.status})`);
    (e as Error & { transient?: boolean }).transient = transient(r.status);
    throw e;
  }
  access = { key, token: r.json.access_token, exp: Date.now() + Number(r.json.expires_in ?? 3600) * 1000 };
  return access.token;
}

const strData = (d: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(d).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));

export async function sendFcm(
  s: Settings,
  token: string,
  msg: { title: string; body: string; data: Record<string, unknown> },
): Promise<Result> {
  const f = s.fcm;
  if (!f) return { kind: 'failed', error: 'Android push is not set up (Messaging → Push)' };
  let bearer: string;
  try {
    bearer = await accessToken(f, s.dev.fcmToken ?? f.tokenUri);
  } catch (e) {
    const err = e as Error & { transient?: boolean };
    return err.transient ? { kind: 'retry', error: err.message } : { kind: 'failed', error: `${err.message}: check the service-account file` };
  }
  const base = s.dev.fcm ?? 'https://fcm.googleapis.com';
  try {
    const r = await call(`${base}/v1/projects/${encodeURIComponent(f.projectId)}/messages:send`, {
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        message: {
          token,
          notification: { title: msg.title, body: msg.body },
          data: strData(msg.data),
          android: { priority: 'high' },
        },
      }),
    });
    if (r.status === 200) return { kind: 'sent', providerId: r.json?.name };
    const status = String(r.json?.error?.status ?? '');
    const code = (r.json?.error?.details ?? []).map((d: { errorCode?: string }) => d.errorCode).find(Boolean) ?? status;
    const text = `Google: ${code || `HTTP ${r.status}`}`;
    if (code === 'UNREGISTERED' || r.status === 404) return { kind: 'failed', error: text, deadToken: true };
    if (code === 'INVALID_ARGUMENT' && /token/i.test(String(r.json?.error?.message ?? '')))
      return { kind: 'failed', error: text, deadToken: true };
    if (r.status === 401) access = null;
    if (transient(r.status) || r.status === 401) return { kind: 'retry', error: text };
    return { kind: 'failed', error: text };
  } catch (e) {
    return networkError(e);
  }
}
