// "Is there a newer version?" — the dashboard reads one small public file (the update feed) that
// lists the latest HSE - BEnd version and the latest HSE BEnd app. Nothing about this server is sent:
// it is a plain GET of a fixed address. Checked at most every 6 hours; failures just mean "unknown".
import { config } from './config.js';

/** The update feed. Fixed in the code (not a setting); empty = checking is off. */
export const UPDATE_FEED = '';

export interface Feed {
  dashboard?: { version?: string; date?: string; notes?: string };
  app?: { version?: string; mac?: string; android?: string; ios?: string; notes?: string };
}
export interface Updates {
  current: string;
  latest: string | null; // newest HSE - BEnd version, when known
  available: boolean; // latest is newer than this server
  notes: string | null;
  date: string | null;
  app: { version: string; mac: string | null; android: string | null; ios: string | null; notes: string | null } | null;
  checkedAt: string | null;
}

const EVERY = 6 * 60 * 60 * 1000;
const VERSION = /^\d+(\.\d+){0,3}$/;
const text = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, max) : '');
const link = (v: unknown) => (typeof v === 'string' && /^https:\/\/[^\s"'<>]+$/.test(v) && v.length < 500 ? v : null);

/** 1.10.0 > 1.9.2 (numbers, not text). */
export function newer(a: string, b: string): boolean {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0;
  }
  return false;
}

/** Only well-formed values from the feed reach the screen. */
export function read(feed: Feed, current: string, checkedAt: string | null): Updates {
  const latest = text(feed.dashboard?.version, 20);
  const appV = text(feed.app?.version, 20);
  const ok = VERSION.test(latest);
  return {
    current,
    latest: ok ? latest : null,
    available: ok && VERSION.test(current) && newer(latest, current),
    notes: ok ? text(feed.dashboard?.notes, 2000) || null : null,
    date: ok ? text(feed.dashboard?.date, 30) || null : null,
    app: VERSION.test(appV)
      ? { version: appV, mac: link(feed.app?.mac), android: link(feed.app?.android), ios: link(feed.app?.ios), notes: text(feed.app?.notes, 2000) || null }
      : null,
    checkedAt,
  };
}

let cache: { at: number; feed: Feed } | null = null;
let inflight: Promise<void> | null = null;

async function load(url: string): Promise<void> {
  try {
    const r = await fetch(url, { headers: { accept: 'application/json' }, redirect: 'follow', signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error(String(r.status));
    const body = await r.text();
    if (body.length > 20_000) throw new Error('too big');
    cache = { at: Date.now(), feed: JSON.parse(body) as Feed };
  } catch {
    cache = { at: Date.now(), feed: cache?.feed ?? {} }; // keep the last good answer; try again later
  }
}

export async function updates(url = UPDATE_FEED): Promise<Updates> {
  if (url && (!cache || Date.now() - cache.at > EVERY)) {
    inflight ??= load(url).finally(() => (inflight = null));
    await inflight;
  }
  return read(cache?.feed ?? {}, config.productVersion, cache ? new Date(cache.at).toISOString() : null);
}
