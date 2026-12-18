// Messaging page: provider settings (secrets encrypted, never sent back), devices, message log,
// retry, and test sends.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { pool } from '../db.js';
import { bad, notFound } from '../errors.js';
import { logActivity } from '../admin-auth.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function encrypt(text: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', config.messagingSecretsKey, iv);
  const ct = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

function decryptWith(key: Buffer, blob: string): string {
  const raw = Buffer.from(blob, 'base64');
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
}

/**
 * At start: tell the messaging service how to recognise the service key (a hash, never the key),
 * and move provider secrets saved with the old JWT_SECRET-derived key to the messaging key.
 */
export async function prepareMessaging(log: (m: string) => void): Promise<void> {
  const exists = await pool.query(`SELECT to_regclass('messaging.settings') IS NOT NULL AS ok`);
  if (!exists.rows[0]?.ok) return;
  await pool
    .query('UPDATE messaging.settings SET service_key_sha256 = $1', [createHash('sha256').update(config.serviceRoleKey).digest('hex')])
    .catch(() => {});
  if (config.messagingSecretsKey.equals(config.legacyMessagingSecretsKey)) return;
  const r = (await pool.query('SELECT * FROM messaging.settings LIMIT 1')).rows[0] ?? {};
  for (const col of ['apns_p8_enc', 'fcm_sa_enc', 'wa_token_enc', 'wa_app_secret_enc'] as const) {
    const v = r[col] as string | null;
    if (!v) continue;
    try {
      decryptWith(config.messagingSecretsKey, v);
      continue; // already on the new key
    } catch {
      /* try the old one */
    }
    try {
      const plain = decryptWith(config.legacyMessagingSecretsKey, v);
      await pool.query(`UPDATE messaging.settings SET ${col} = $1`, [encrypt(plain)]);
      log(`messaging: ${col} moved to the messaging key`);
    } catch {
      log(`messaging: ${col} could not be read with either key (save it again in Messaging)`);
    }
  }
}

const str = (v: unknown, max = 500) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const mask = (t: string) => (t.length > 14 ? `${t.slice(0, 6)}…${t.slice(-4)}` : t);

export async function messagingRoutes(app: FastifyInstance) {
  app.get('/api/messaging', async () => {
    const [s, devices, last, health] = await Promise.all([
      pool.query('SELECT * FROM messaging.settings LIMIT 1'),
      pool.query(
        `SELECT platform, count(*) FILTER (WHERE disabled_at IS NULL)::int AS active, count(*)::int AS total
           FROM messaging.devices GROUP BY platform`,
      ),
      pool.query(
        `SELECT channel, status, count(*)::int AS n FROM messaging.messages
          WHERE created_at > now() - interval '24 hours' GROUP BY channel, status`,
      ),
      fetch(`${config.messagingUrl}/health`, { signal: AbortSignal.timeout(2000) })
        .then((r) => r.ok)
        .catch(() => false),
    ]);
    const r = s.rows[0] ?? {};
    return {
      running: health,
      push: {
        apns: {
          keyId: r.apns_key_id ?? '',
          teamId: r.apns_team_id ?? '',
          bundleId: r.apns_bundle_id ?? '',
          sandbox: !!r.apns_sandbox,
          hasKey: !!r.apns_p8_enc,
        },
        fcm: { projectId: r.fcm_project_id ?? '', clientEmail: r.fcm_client_email ?? '', hasServiceAccount: !!r.fcm_sa_enc },
        minimal: { on: !!r.push_minimal, title: r.minimal_title, body: r.minimal_body },
      },
      whatsapp: {
        phoneNumberId: r.wa_phone_number_id ?? '',
        apiVersion: r.wa_api_version,
        hasToken: !!r.wa_token_enc,
        // delivery status (Meta → webhook): the address is shown by the page (it knows the API URL)
        hasAppSecret: !!r.wa_app_secret_enc,
        verifyToken: r.wa_verify_token ?? null,
      },
      devices: devices.rows,
      last24h: last.rows,
    };
  });

  app.put('/api/messaging/push', async (req) => {
    const b = (req.body ?? {}) as Record<string, any>;
    const sets: string[] = [];
    const vals: unknown[] = [];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (b.apns) {
      if (b.apns.clear === true) {
        for (const c of ['apns_key_id', 'apns_team_id', 'apns_bundle_id', 'apns_p8_enc']) set(c, null);
      } else {
        const keyId = str(b.apns.keyId, 20);
        const teamId = str(b.apns.teamId, 20);
        const bundleId = str(b.apns.bundleId, 200);
        if (!/^[A-Z0-9]{10}$/.test(keyId)) throw bad('Apple Key ID: 10 letters/numbers (from the key page in your Apple developer account)');
        if (!/^[A-Z0-9]{10}$/.test(teamId)) throw bad('Apple Team ID: 10 letters/numbers');
        if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(bundleId)) throw bad('Bundle ID looks like com.company.app');
        set('apns_key_id', keyId);
        set('apns_team_id', teamId);
        set('apns_bundle_id', bundleId);
        set('apns_sandbox', b.apns.sandbox === true);
        if (typeof b.apns.p8 === 'string' && b.apns.p8.trim()) {
          try {
            const k = createPrivateKey(b.apns.p8.trim());
            if (k.asymmetricKeyType !== 'ec') throw new Error();
          } catch {
            throw bad('That is not an Apple .p8 key file');
          }
          set('apns_p8_enc', encrypt(b.apns.p8.trim()));
        }
      }
    }
    if (b.fcm) {
      if (b.fcm.clear === true) {
        for (const c of ['fcm_project_id', 'fcm_client_email', 'fcm_sa_enc']) set(c, null);
      } else if (typeof b.fcm.serviceAccount === 'string' && b.fcm.serviceAccount.trim()) {
        let j: Record<string, string>;
        try {
          j = JSON.parse(b.fcm.serviceAccount);
          if (j.type !== 'service_account' || !j.project_id || !j.client_email || !j.private_key) throw new Error();
          createPrivateKey(j.private_key);
        } catch {
          throw bad('That is not a Firebase service-account file (Project settings → Service accounts → Generate new private key)');
        }
        const keep = { type: j.type, project_id: j.project_id, client_email: j.client_email, private_key: j.private_key, token_uri: j.token_uri };
        set('fcm_project_id', j.project_id);
        set('fcm_client_email', j.client_email);
        set('fcm_sa_enc', encrypt(JSON.stringify(keep)));
      }
    }
    if (b.minimal) {
      set('push_minimal', b.minimal.on === true);
      if (typeof b.minimal.title === 'string') set('minimal_title', str(b.minimal.title, 100) || 'New update');
      if (typeof b.minimal.body === 'string') set('minimal_body', str(b.minimal.body, 200));
    }
    if (!sets.length) throw bad('Nothing to save');
    await pool.query(`UPDATE messaging.settings SET ${sets.join(', ')}, updated_at = now()`, vals);
    await logActivity(req, 'messaging_push_settings');
    return { ok: true };
  });

  app.put('/api/messaging/whatsapp', async (req) => {
    const b = (req.body ?? {}) as Record<string, any>;
    if (b.clear === true) {
      await pool.query(
        `UPDATE messaging.settings SET wa_phone_number_id = NULL, wa_token_enc = NULL, wa_app_secret_enc = NULL, wa_verify_token = NULL, updated_at = now()`,
      );
    } else {
      const id = str(b.phoneNumberId, 30);
      const version = str(b.apiVersion, 10) || 'v25.0';
      if (!/^\d{5,25}$/.test(id)) throw bad('Phone number ID: the number from WhatsApp → API Setup (not the phone number itself)');
      if (!/^v\d{2}\.\d$/.test(version)) throw bad('API version looks like v25.0');
      const token = str(b.token, 1000);
      if (token && !/^[A-Za-z0-9_-]{20,}$/.test(token)) throw bad('That does not look like a WhatsApp access token');
      const appSecret = str(b.appSecret, 200);
      if (appSecret && !/^[0-9a-f]{32}$/i.test(appSecret)) throw bad('App secret: 32 letters and numbers, from the Meta app → App settings → Basic');
      // the verify token is made here once (Meta asks for it when the webhook address is saved)
      await pool.query(
        `UPDATE messaging.settings SET wa_phone_number_id = $1, wa_api_version = $2,
           wa_token_enc = COALESCE($3, wa_token_enc), wa_app_secret_enc = COALESCE($4, wa_app_secret_enc),
           wa_verify_token = COALESCE(wa_verify_token, $5), updated_at = now()`,
        [id, version, token ? encrypt(token) : null, appSecret ? encrypt(appSecret) : null, randomBytes(18).toString('base64url')],
      );
    }
    await logActivity(req, 'messaging_whatsapp_settings');
    return { ok: true };
  });

  app.get('/api/messaging/messages', async (req) => {
    const q = req.query as { channel?: string; status?: string };
    const where: string[] = [];
    const vals: unknown[] = [];
    if (q.channel && ['push', 'whatsapp', 'email'].includes(q.channel)) where.push(`m.channel = $${vals.push(q.channel)}`);
    if (q.status && ['queued', 'sent', 'partial', 'failed'].includes(q.status)) where.push(`m.status = $${vals.push(q.status)}`);
    const r = await pool.query(
      `SELECT m.id, m.channel, m.source, m.status, m.recipients, m.created_at, m.finished_at,
              CASE m.channel WHEN 'push' THEN m.content->>'title' WHEN 'email' THEN m.content->>'subject'
                   ELSE coalesce(m.content->>'template', left(m.content->>'text', 80)) END AS summary,
              (SELECT d.address FROM messaging.deliveries d WHERE d.message_id = m.id ORDER BY d.id LIMIT 1) AS first_address,
              (SELECT count(*)::int FROM messaging.deliveries d WHERE d.message_id = m.id AND d.status = 'sent') AS sent,
              (SELECT count(*)::int FROM messaging.deliveries d WHERE d.message_id = m.id AND d.delivered_at IS NOT NULL) AS delivered,
              (SELECT count(*)::int FROM messaging.deliveries d WHERE d.message_id = m.id AND d.read_at IS NOT NULL) AS read
         FROM messaging.messages m ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY m.created_at DESC LIMIT 100`,
      vals,
    );
    return {
      messages: r.rows.map((m) => ({ ...m, first_address: m.channel === 'push' ? null : m.first_address })),
    };
  });

  app.get('/api/messaging/messages/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    if (!UUID.test(id)) throw notFound('Message not found');
    const m = await pool.query('SELECT * FROM messaging.messages WHERE id = $1', [id]);
    if (!m.rows[0]) throw notFound('Message not found');
    const d = await pool.query(
      `SELECT d.id, d.address, d.platform, d.status, d.attempts, d.error, d.provider_id, d.sent_at, d.next_attempt_at, d.delivered_at, d.read_at,
              u.email AS user_email
         FROM messaging.deliveries d LEFT JOIN auth.users u ON u.id = d.user_id
        WHERE d.message_id = $1 ORDER BY d.id`,
      [id],
    );
    return {
      message: m.rows[0],
      deliveries: d.rows.map((x) => ({ ...x, address: m.rows[0].channel === 'push' ? mask(x.address) : x.address })),
    };
  });

  app.post('/api/messaging/messages/:id/retry', async (req) => {
    const id = (req.params as { id: string }).id;
    if (!UUID.test(id)) throw notFound('Message not found');
    const r = await pool.query(
      `UPDATE messaging.deliveries SET status = 'queued', attempts = 0, next_attempt_at = now(), error = NULL
        WHERE message_id = $1 AND status = 'failed' RETURNING id`,
      [id],
    );
    if (!r.rowCount) throw bad('Nothing to retry');
    await pool.query(`UPDATE messaging.messages SET status = 'queued', finished_at = NULL WHERE id = $1`, [id]);
    await pool.query(`SELECT pg_notify('hse_messaging', '')`);
    await logActivity(req, 'messaging_retry', id);
    return { ok: true, retried: r.rowCount };
  });

  app.get('/api/messaging/devices', async () => {
    const r = await pool.query(
      `SELECT d.id, d.platform, d.token, d.app_version, d.last_seen_at, d.disabled_at, d.last_error, u.email AS user_email
         FROM messaging.devices d LEFT JOIN auth.users u ON u.id = d.user_id
        ORDER BY d.last_seen_at DESC LIMIT 200`,
    );
    return { devices: r.rows.map((d) => ({ ...d, token: mask(d.token) })) };
  });

  app.delete('/api/messaging/devices/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    if (!UUID.test(id)) throw notFound('Device not found');
    await pool.query('DELETE FROM messaging.devices WHERE id = $1', [id]);
    await logActivity(req, 'messaging_device_removed', id);
    return { ok: true };
  });

  // Test sends from the dashboard (same queue as everything else).
  app.post('/api/messaging/test', async (req) => {
    const b = (req.body ?? {}) as Record<string, any>;
    let id: string;
    try {
      if (b.channel === 'push') {
        const email = str(b.email, 254).toLowerCase();
        const u = await pool.query('SELECT id FROM auth.users WHERE lower(email) = $1', [email]);
        if (!u.rows[0]) throw bad('No user with that email');
        id = (
          await pool.query(`SELECT messaging.send_push(ARRAY[$1]::uuid[], $2, $3, '{}'::jsonb, 'dashboard') AS id`, [
            u.rows[0].id,
            str(b.title, 200) || 'Test notification',
            str(b.body, 500) || 'Sent from your dashboard.',
          ])
        ).rows[0].id;
      } else if (b.channel === 'email') {
        id = (
          await pool.query(`SELECT messaging.send_email($1, $2, $3, NULL, 'dashboard') AS id`, [
            str(b.to, 254),
            str(b.subject, 300) || 'Test email',
            `<p>${(str(b.body, 2000) || 'Sent from your dashboard.').replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' })[c]!)}</p>`,
          ])
        ).rows[0].id;
      } else if (b.channel === 'whatsapp') {
        const params = Array.isArray(b.params) ? b.params.map((x: unknown) => str(x, 1000)).filter(Boolean) : [];
        id = (
          await pool.query(`SELECT messaging.send_whatsapp($1, $2, $3, $4::text[], NULL, 'dashboard') AS id`, [
            str(b.to, 30),
            str(b.template, 512) || 'hello_world',
            str(b.language, 10) || 'en_US',
            params,
          ])
        ).rows[0].id;
      } else throw bad('Unknown channel');
    } catch (e) {
      const m = (e as Error).message;
      if (/^send_\w+: /.test(m)) throw bad(m.replace(/^send_\w+: /, ''));
      throw e;
    }
    await logActivity(req, `messaging_test_${b.channel}`, id);
    return { id };
  });
}
