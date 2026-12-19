// Alerts: every minute, check that the stack is healthy and tell the admins (email, WhatsApp) when
// something goes wrong — and again when it's fixed. Problems are remembered in the database, so one
// problem gives one alert (plus a reminder every 24 h while it lasts), not one per minute.
//
// Checks: a service not answering for 2 minutes · disk fuller than the set limit · daily backup failed
//         or older than 26 h · point-in-time backup failed or stale · the database's change log
//         (WAL) can't be saved · the off-site copy of recent changes is behind · HTTPS certificate
//         expiring within 14 days.
// Not covered (can't be, from inside): the whole server being down — use an outside uptime check.
import { statfs } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { logActivity } from './admin-auth.js';
import { config } from './config.js';
import { controlPool as pool } from './db.js'; // server-wide (docs/TECHNICAL.md)
import { bad } from './errors.js';
import { SERVICE_NAMES, serviceStatus } from './health.js';

const SERVICE_GRACE_S = Math.max(0, Number(process.env.ALERT_SERVICE_GRACE_SECONDS ?? 120) || 0);
const REMIND_AFTER_MS = 24 * 3600_000;
const RETRY_FAILED_SEND_MS = 10 * 60_000;
const DAY_H = 26;

export interface AlertSettings {
  enabled: boolean;
  emails: string[];
  whatsapp: string[];
  whatsapp_template: string;
  whatsapp_language: string;
  disk_percent: number;
}
interface Problem {
  key: string;
  title: string;
  detail?: string;
  graceS: number;
}
interface StateRow {
  key: string;
  title: string;
  detail: string | null;
  since: Date;
  notified_at: Date | null;
}

const EMAIL_RE = /^[^\s@<>()",;:]{1,64}@[a-z0-9.-]{1,253}\.[a-z]{2,63}$/i;
const PHONE_RE = /^\+[1-9][0-9]{7,14}$/;

async function loadSettings(): Promise<AlertSettings> {
  const { rows } = await pool.query(
    'SELECT enabled, emails, whatsapp, whatsapp_template, whatsapp_language, disk_percent FROM hse_dashboard.alert_settings WHERE id = 1',
  );
  return rows[0] ?? { enabled: false, emails: [], whatsapp: [], whatsapp_template: '', whatsapp_language: 'en', disk_percent: 85 };
}

const hoursAgo = (d: Date) => Math.floor((Date.now() - d.getTime()) / 3600_000);
const utc = (d: Date) => `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;

export async function diskUsage(): Promise<{ percent: number; freeGb: number } | null> {
  try {
    const s = await statfs('/');
    if (!s.blocks) return null;
    return { percent: Math.round((1 - s.bavail / s.blocks) * 100), freeGb: Math.round(((s.bavail * s.bsize) / 1e9) * 10) / 10 };
  } catch {
    return null;
  }
}

/** Everything that's wrong right now. */
async function findProblems(s: AlertSettings): Promise<Problem[]> {
  const out: Problem[] = [];
  const { services } = await serviceStatus();
  for (const [name, up] of Object.entries(services)) {
    if (!up) out.push({ key: `service:${name}`, title: `${SERVICE_NAMES[name] ?? name} is not answering`, graceS: SERVICE_GRACE_S });
  }

  const disk = await diskUsage();
  if (disk && disk.percent >= s.disk_percent) {
    out.push({ key: 'disk', title: `The server's disk is ${disk.percent}% full`, detail: `${disk.freeGb} GB free`, graceS: 0 });
  }

  if (!services.database) return out; // the rest is read from the database

  // Backups (written by scripts/backup.sh)
  const runs = await pool
    .query<{ kind: string; ok: boolean; finished_at: Date; message: string | null; last_ok: Date | null }>(
      `SELECT DISTINCT ON (kind) kind, ok, finished_at, message,
              (SELECT max(finished_at) FROM hse_platform.backup_runs b2 WHERE b2.kind = b.kind AND b2.ok) AS last_ok
         FROM hse_platform.backup_runs b ORDER BY kind, finished_at DESC`,
    )
    .then((r) => new Map(r.rows.map((x) => [x.kind, x])))
    .catch(() => new Map());
  const daily = runs.get('daily');
  if (daily && !daily.ok) {
    out.push({ key: 'backup', title: 'The daily backup failed', detail: `${daily.message ?? ''} (${utc(daily.finished_at)})`.trim(), graceS: 0 });
  } else if (daily?.last_ok && hoursAgo(daily.last_ok) >= DAY_H) {
    out.push({ key: 'backup', title: `No backup for ${hoursAgo(daily.last_ok)} hours`, detail: 'Check the cron line for scripts/backup.sh', graceS: 0 });
  } else if (!daily && config.isProduction) {
    out.push({ key: 'backup', title: 'No backup has run yet', detail: 'Set up the daily backup (docs/INSTALL.md, Backups)', graceS: DAY_H * 3600 });
  }
  const pitr = runs.get('pitr');
  if (pitr && !pitr.ok) {
    out.push({ key: 'pitr', title: 'The point-in-time backup failed', detail: (pitr.message ?? '').slice(0, 300), graceS: 0 });
  } else if (pitr?.last_ok && hoursAgo(pitr.last_ok) >= DAY_H) {
    out.push({ key: 'pitr', title: `No point-in-time backup for ${hoursAgo(pitr.last_ok)} hours`, graceS: 0 });
  }
  const off = runs.get('pitr_offsite');
  if (off && !off.ok) {
    out.push({ key: 'pitr_offsite', title: 'Copying recent changes off the server failed', detail: (off.message ?? '').slice(0, 300), graceS: 15 * 60 });
  } else if (off?.last_ok && Date.now() - off.last_ok.getTime() > 3600_000) {
    const min = Math.floor((Date.now() - off.last_ok.getTime()) / 60_000);
    out.push({ key: 'pitr_offsite', title: `The off-site copy of recent changes is ${min} minutes behind`, detail: 'Check the cron line for backup.sh --pitr-offsite', graceS: 0 });
  }

  // The database's change log (WAL) must be saved for point-in-time recovery; if it can't be, it also piles up on disk.
  const arch = await pool
    .query<{ failing: boolean; wal: string | null }>(
      `SELECT last_failed_time > coalesce(last_archived_time, '-infinity') AS failing, last_failed_wal AS wal FROM pg_stat_archiver`,
    )
    .then((r) => r.rows[0])
    .catch(() => null);
  if (arch?.failing) {
    out.push({
      key: 'wal',
      title: "The database's change log can't be saved",
      detail: 'Point-in-time backup is stopped and the log piles up on the disk. See: docker compose logs db',
      graceS: 300,
    });
  }

  // HTTPS certificate (checked by scripts/backup.sh in production)
  const cert = await pool
    .query<{ domain: string; expires_at: string }>(`SELECT value->>'domain' AS domain, value->>'expires_at' AS expires_at FROM hse_platform.checks WHERE name = 'tls_cert'`)
    .then((r) => r.rows[0])
    .catch(() => null);
  if (cert?.expires_at) {
    const days = Math.floor((new Date(cert.expires_at).getTime() - Date.now()) / 86_400_000);
    if (Number.isFinite(days) && days < 14) {
      out.push({
        key: 'cert',
        title: days < 0 ? `The HTTPS certificate for ${cert.domain} has expired` : `The HTTPS certificate for ${cert.domain} expires in ${days} days`,
        detail: 'It should renew by itself: check  docker compose logs https',
        graceS: 0,
      });
    }
  }
  return out;
}

// ------------------------------------------------------------------ sending
async function sendEmail(to: string, subject: string, text: string): Promise<string | null> {
  try {
    const r = await fetch(`${config.authUrl}/admin/email`, {
      method: 'POST',
      headers: { apikey: config.serviceRoleKey, authorization: `Bearer ${config.serviceRoleKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ to, subject, text }),
      signal: AbortSignal.timeout(20_000),
    });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string; msg?: string };
    return r.ok && j.ok ? null : (j.error ?? j.msg ?? `error ${r.status}`).slice(0, 120);
  } catch {
    return 'Auth is not answering';
  }
}

async function sendWhatsApp(s: AlertSettings, to: string, line: string): Promise<string | null> {
  if (!s.whatsapp_template) return 'no template set';
  try {
    // Meta allows business-started messages only from an approved template; the alert is its {{1}}.
    await pool.query(`SELECT messaging.send_whatsapp($1, $2, $3, ARRAY[$4]::text[], NULL, 'alerts')`, [
      to,
      s.whatsapp_template,
      s.whatsapp_language,
      line.replace(/\s+/g, ' ').slice(0, 900),
    ]);
    return null;
  } catch (e) {
    return (e as Error).message.slice(0, 120);
  }
}

/** Sends one message to everyone; returns "email ✓ · WhatsApp ✗ (reason)" and whether anything went out. */
async function deliver(s: AlertSettings, subject: string, text: string, line: string): Promise<{ sent: string; any: boolean }> {
  const parts: string[] = [];
  let any = false;
  for (const e of s.emails) {
    const err = await sendEmail(e, subject, text);
    parts.push(err ? `${e} ✗ (${err})` : `${e} ✓`);
    if (!err) any = true;
  }
  for (const p of s.whatsapp) {
    const err = await sendWhatsApp(s, p, line);
    parts.push(err ? `${p} ✗ (${err})` : `${p} ✓ queued`);
    if (!err) any = true;
  }
  return { sent: parts.join(' · ') || 'no one to tell (add an email or a WhatsApp number)', any };
}

function compose(problems: StateRow[], fixed: StateRow[], reminder: boolean) {
  const name = config.projectName;
  const head = problems[0]
    ? `${problems[0].title}${problems.length > 1 ? ` (+${problems.length - 1} more)` : ''}`
    : `Fixed: ${fixed[0]?.title ?? ''}${fixed.length > 1 ? ` (+${fixed.length - 1} more)` : ''}`;
  const subject = `${name}: ${reminder && problems.length ? 'still: ' : ''}${head}`;
  const lines = [`${name} — alert from ${config.productName}`, ''];
  if (problems.length) {
    lines.push(reminder ? 'Still not fixed:' : 'Problem:');
    for (const p of problems) lines.push(`• ${p.title} — since ${utc(p.since)}${p.detail ? `\n  ${p.detail}` : ''}`);
    lines.push('');
  }
  if (fixed.length) {
    lines.push('Fixed:');
    for (const p of fixed) lines.push(`✓ ${p.title}`);
    lines.push('');
  }
  lines.push('Open the dashboard (through your SSH tunnel) → API & Settings → Alerts for details.');
  const line = [
    problems.length ? `${problems.map((p) => p.title).join('; ')}` : '',
    fixed.length ? `Fixed: ${fixed.map((p) => p.title).join('; ')}` : '',
  ]
    .filter(Boolean)
    .join('. ');
  return { subject, text: lines.join('\n'), line: `${name}: ${line}` };
}

// ------------------------------------------------------------------ one check
let running: Promise<unknown> | null = null;

export async function runCheck(): Promise<{ problems: StateRow[] }> {
  while (running) await running.catch(() => undefined); // one check at a time
  const p = checkOnce();
  running = p;
  try {
    return await p;
  } finally {
    running = null;
  }
}

async function checkOnce(): Promise<{ problems: StateRow[] }> {
  const s = await loadSettings();
  const found = await findProblems(s);
  const { rows: state } = await pool.query<StateRow>('SELECT key, title, detail, since, notified_at FROM hse_dashboard.alert_state');
  const byKey = new Map(state.map((r) => [r.key, r]));
  const current: (StateRow & { graceS: number })[] = [];
  for (const p of found) {
    const old = byKey.get(p.key);
    const { rows } = await pool.query<StateRow>(
      `INSERT INTO hse_dashboard.alert_state (key, title, detail) VALUES ($1, $2, $3)
       ON CONFLICT (key) DO UPDATE SET title = EXCLUDED.title, detail = EXCLUDED.detail, checked_at = now()
       RETURNING key, title, detail, since, notified_at`,
      [p.key, p.title, p.detail ?? null],
    );
    current.push({ ...(rows[0] ?? { ...p, detail: p.detail ?? null, since: old?.since ?? new Date(), notified_at: null }), graceS: p.graceS });
  }
  const now = new Date(Date.now() + 1000); // (after the inserts above; 1 s for clock rounding)
  const foundKeys = new Set(found.map((p) => p.key));
  const fixed = state.filter((r) => !foundKeys.has(r.key));

  const due = current.filter(
    (r) =>
      now.getTime() - new Date(r.since).getTime() >= r.graceS * 1000 &&
      (!r.notified_at || now.getTime() - new Date(r.notified_at).getTime() >= REMIND_AFTER_MS),
  );
  const fixedTold = fixed.filter((r) => r.notified_at);
  if (s.enabled && (due.length || fixedTold.length)) {
    const reminder = due.length > 0 && due.every((r) => r.notified_at);
    const msg = compose(due, fixedTold, reminder);
    const { sent, any } = await deliver(s, msg.subject, msg.text, msg.line);
    // nothing went out: try again in 10 minutes rather than in 24 hours
    const mark = any ? now : new Date(now.getTime() - REMIND_AFTER_MS + RETRY_FAILED_SEND_MS);
    for (const r of due) {
      await pool.query('UPDATE hse_dashboard.alert_state SET notified_at = $2 WHERE key = $1', [r.key, mark]);
      const shown = current.find((c) => c.key === r.key);
      await pool.query('INSERT INTO hse_dashboard.alert_events (kind, key, title, sent) VALUES ($1, $2, $3, $4)', [
        r.notified_at ? 'reminder' : 'problem',
        r.key,
        r.title,
        sent,
      ]);
      if (shown && any) shown.notified_at = mark;
    }
    for (const r of fixedTold) {
      await pool.query('INSERT INTO hse_dashboard.alert_events (kind, key, title, sent) VALUES ($1, $2, $3, $4)', ['resolved', r.key, r.title, sent]);
    }
  }
  if (fixed.length) await pool.query('DELETE FROM hse_dashboard.alert_state WHERE key = ANY($1)', [fixed.map((r) => r.key)]);
  await pool.query(`DELETE FROM hse_dashboard.alert_events WHERE at < now() - interval '180 days'`);
  return { problems: current.map(({ graceS: _g, ...r }) => r) };
}

export function startAlerts(log: { warn: (o: unknown, m: string) => void }): void {
  const tick = () => runCheck().catch((e) => log.warn({ err: (e as Error).message }, 'alert check failed'));
  setTimeout(tick, 30_000).unref();
  setInterval(tick, 60_000).unref();
}

// ------------------------------------------------------------------ dashboard API
export async function alertRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/alerts', async () => {
    const [settings, state, events, disk] = await Promise.all([
      loadSettings(),
      pool.query('SELECT key, title, detail, since, notified_at FROM hse_dashboard.alert_state ORDER BY since'),
      pool.query('SELECT at, kind, key, title, sent FROM hse_dashboard.alert_events ORDER BY at DESC, id DESC LIMIT 20'),
      diskUsage(),
    ]);
    return { settings, problems: state.rows, events: events.rows, disk };
  });

  app.put('/api/alerts', async (req) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const list = (v: unknown, re: RegExp, what: string) => {
      const arr = (Array.isArray(v) ? v : [])
        .map((x) => String(x).trim())
        .filter(Boolean);
      if (arr.length > 10) throw bad(`At most 10 ${what}`);
      for (const x of arr) if (!re.test(x)) throw bad(`Not a valid ${what.replace(/s$/, '')}: ${x.slice(0, 60)}`);
      return [...new Set(arr)];
    };
    const emails = list(b.emails, EMAIL_RE, 'email addresses').map((e) => e.toLowerCase());
    const whatsapp = list(
      (Array.isArray(b.whatsapp) ? b.whatsapp : []).map((x) => String(x).replace(/[\s()-]/g, '')),
      PHONE_RE,
      'phone numbers (international format, e.g. +966500000000)',
    );
    const template = String(b.whatsapp_template ?? '').trim();
    if (template && !/^[a-z0-9_]{1,512}$/.test(template)) throw bad('Template name: lowercase letters, digits and _ only');
    if (whatsapp.length && !template) throw bad('WhatsApp needs an approved message template (Meta only allows templates for alerts)');
    const language = String(b.whatsapp_language ?? 'en').trim();
    if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(language)) throw bad('Template language like en, ar or en_US');
    const disk = Number(b.disk_percent ?? 85);
    if (!Number.isInteger(disk) || disk < 50 || disk > 99) throw bad('Disk limit: 50 to 99 %');
    const enabled = b.enabled === true;
    if (enabled && !emails.length && !whatsapp.length) throw bad('Add an email address or a WhatsApp number first');
    await pool.query(
      `UPDATE hse_dashboard.alert_settings SET enabled = $1, emails = $2, whatsapp = $3, whatsapp_template = $4,
              whatsapp_language = $5, disk_percent = $6, updated_at = now() WHERE id = 1`,
      [enabled, emails, whatsapp, template, language, disk],
    );
    await logActivity(req, 'alerts_settings', enabled ? 'on' : 'off');
    return { settings: await loadSettings() };
  });

  app.post('/api/alerts/test', async (req) => {
    const s = await loadSettings();
    if (!s.emails.length && !s.whatsapp.length) throw bad('Add an email address or a WhatsApp number first');
    const name = config.projectName;
    const { sent } = await deliver(
      s,
      `${name}: test alert`,
      `${name} — test alert from ${config.productName}.\n\nIf you can read this, alerts reach you. Nothing is wrong.`,
      `${name}: test alert. Nothing is wrong.`,
    );
    await pool.query("INSERT INTO hse_dashboard.alert_events (kind, title, sent) VALUES ('test', 'Test alert', $1)", [sent]);
    await logActivity(req, 'alerts_test');
    return { sent };
  });

  app.post('/api/alerts/check', async () => runCheck());
}
