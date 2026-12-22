// Outgoing HTTP for jobs and webhooks.
//  - Calls to functions go to the gateway with the service key.
//  - Calls to URLs: http(s) only, and the address is checked at connect time, so a URL can
//    never reach this server's private network (database, dashboard…), even via DNS tricks.
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { Agent, request } from 'undici';
import { config } from './config.js';
import { projects, serviceKey } from './db.js';

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['::ffff:0:0', 96]] as const) {
  blocked.addSubnet(net, bits, 'ipv6');
}
export const isPrivate = (ip: string) => blocked.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');

class BlockedAddress extends Error {}

const safeAgent = new Agent({
  connect: {
    lookup(hostname, options, cb) {
      dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
        if (err) return cb(err, '', 4);
        const list = addresses as LookupAddress[];
        const bad = list.find((a) => isPrivate(a.address));
        if (bad && !config.allowPrivate) return cb(new BlockedAddress(`blocked: ${hostname} is a private address`), '', 4);
        const a = list[0]!;
        // undici may ask for all addresses or one
        if ((options as { all?: boolean }).all) return (cb as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
        cb(null, a.address, a.family);
      });
    },
  },
});
const internalAgent = new Agent();

export interface CallResult {
  ok: boolean;
  status: number | null;
  body: string;
  error: string | null;
  ms: number;
}

export function checkUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'Invalid URL';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'Only http(s) URLs are allowed';
  if (u.username || u.password) return 'Put credentials in headers, not in the URL';
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && isPrivate(host) && !config.allowPrivate) return 'Private / internal addresses are not allowed';
  return null;
}

export async function call(
  target: { kind: 'function'; name: string } | { kind: 'url'; url: string },
  opts: { method: string; headers?: Record<string, string>; body?: string | null; timeoutS: number },
): Promise<CallResult> {
  const started = Date.now();
  const headers: Record<string, string> = { 'user-agent': 'HSE-Stack/1.0', ...(opts.headers ?? {}) };
  let url: string;
  if (target.kind === 'function') {
    // the function of the same project environment (docs/TECHNICAL.md)
    url = `${config.gatewayUrl}${projects.current().path}/functions/v1/${encodeURIComponent(target.name)}`;
    const key = serviceKey();
    // the service key wins over a typed Authorization / apikey, however it is written
    for (const k of Object.keys(headers)) if (/^(authorization|apikey)$/i.test(k)) delete headers[k];
    headers.apikey = key;
    headers.authorization = `Bearer ${key}`;
  } else {
    const problem = checkUrl(target.url);
    if (problem) return { ok: false, status: null, body: '', error: problem, ms: 0 };
    url = target.url;
  }
  if (opts.body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
  try {
    const res = await request(url, {
      method: opts.method as 'POST',
      headers,
      body: opts.method === 'GET' ? undefined : (opts.body ?? undefined),
      dispatcher: target.kind === 'function' ? internalAgent : safeAgent,
      headersTimeout: opts.timeoutS * 1000,
      bodyTimeout: opts.timeoutS * 1000,
      maxRedirections: 0,
    } as Parameters<typeof request>[1]);
    // Read at most maxResponseBytes of the answer (kept for the history view).
    let body = '';
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.length;
      if (body.length < config.maxResponseBytes) body += chunk.toString('utf8');
      if (size > config.maxResponseBytes * 4) break;
    }
    if (body.length > config.maxResponseBytes) body = body.slice(0, config.maxResponseBytes);
    const ok = res.statusCode >= 200 && res.statusCode < 300;
    return { ok, status: res.statusCode, body, error: ok ? null : `HTTP ${res.statusCode}`, ms: Date.now() - started };
  } catch (e) {
    const err = e as Error & { cause?: Error; code?: string };
    const msg = err instanceof BlockedAddress || err.cause instanceof BlockedAddress
      ? (err.cause ?? err).message
      : err.code === 'UND_ERR_HEADERS_TIMEOUT' || err.code === 'UND_ERR_BODY_TIMEOUT'
        ? `timed out after ${opts.timeoutS} s`
        : (err.cause?.message ?? err.message);
    return { ok: false, status: null, body: '', error: msg, ms: Date.now() - started };
  }
}
