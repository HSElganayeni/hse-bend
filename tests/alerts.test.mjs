// Alerts (dashboard) and the database side of point-in-time backups.
import { dash, db, ok, section, TEST_DOMAIN } from './lib.mjs';

const TO = `hse-test-alerts@${TEST_DOMAIN}`;
const events = async (key, kind, since) =>
  (await db.query('SELECT kind, sent FROM hse_dashboard.alert_events WHERE key = $1 AND kind = $2 AND at >= $3', [key, kind, since])).rows;

export default async function () {
  section('Point-in-time backup · database side');
  const s = (await db.query(`SELECT current_setting('archive_mode') AS mode, current_setting('archive_command') AS cmd, current_setting('archive_timeout') AS t`)).rows[0];
  ok(s.mode === 'on' && /hse-pgbackrest-archive/.test(s.cmd), `every change is handed to the backup (${s.cmd})`);
  ok(s.t === '1min', `at most 1 minute of changes waits (${s.t})`);
  const arch = (await db.query(`SELECT failed_count, last_failed_time > coalesce(last_archived_time, '-infinity') AS failing FROM pg_stat_archiver`)).rows[0];
  ok(arch.failing !== true, `change log is being saved (failed: ${arch.failed_count})`);
  const t = await db.query(`SELECT to_regclass('hse_platform.backup_runs') IS NOT NULL AS runs, to_regclass('hse_platform.checks') IS NOT NULL AS checks`);
  ok(t.rows[0].runs && t.rows[0].checks, 'backup records for the alerts exist');

  section('Alerts · settings');
  let r = await dash('GET', '/api/alerts');
  const original = r.json?.settings;
  ok(r.status === 200 && original && Array.isArray(r.json.problems), 'alerts page loads');
  ok(r.json.disk && r.json.disk.percent > 0, `disk usage shown (${r.json.disk?.percent}%)`);
  const base = { enabled: false, emails: [], whatsapp: [], whatsapp_template: '', whatsapp_language: 'en', disk_percent: 85 };
  r = await dash('PUT', '/api/alerts', { ...base, emails: ['not-an-email'] });
  ok(r.status === 400, 'invalid email refused');
  r = await dash('PUT', '/api/alerts', { ...base, whatsapp: ['0500000000'], whatsapp_template: 'x' });
  ok(r.status === 400, 'phone not in international format refused');
  r = await dash('PUT', '/api/alerts', { ...base, whatsapp: ['+966500000000'] });
  ok(r.status === 400, 'WhatsApp without an approved template refused');
  r = await dash('PUT', '/api/alerts', { ...base, enabled: true });
  ok(r.status === 400, "can't turn on with no one to tell");
  r = await dash('PUT', '/api/alerts', { ...base, disk_percent: 20 });
  ok(r.status === 400, 'disk limit out of range refused');

  let started = new Date(Date.now() - 1000);
  let certBefore = null;
  // real problems this instance already has (e.g. no backup in the last day): the test must not count or clear them
  const realBefore = (await db.query(`SELECT key FROM hse_dashboard.alert_state WHERE key IN ('cert','pitr','backup')`)).rows.map((x) => x.key);
  try {
    r = await dash('PUT', '/api/alerts', { ...base, enabled: true, emails: [TO] });
    ok(r.status === 200 && r.json?.settings?.enabled, 'turned on with an email address');
    r = await dash('POST', '/api/alerts/test', {});
    ok(r.status === 200 && r.json?.sent?.includes(TO), `test alert sent (${r.json?.sent})`);

    section('Alerts · a failed backup');
    // A real backup problem may already be open on this instance (no backup cron on a test machine):
    // start from a good backup so the test's own failure is a new problem.
    if (realBefore.includes('backup')) {
      await db.query(`INSERT INTO hse_platform.backup_runs (kind, ok, message) VALUES ('daily', true, 'hse-test: ok')`);
      await dash('POST', '/api/alerts/check', {});
      started = new Date();
    }
    await db.query(`INSERT INTO hse_platform.backup_runs (kind, ok, message) VALUES ('daily', false, 'hse-test: failed at: database dump')`);
    r = await dash('POST', '/api/alerts/check', {});
    const p = r.json?.problems?.find((x) => x.key === 'backup');
    ok(p && /failed/.test(p.title), `problem found: "${p?.title}"`);
    let ev = await events('backup', 'problem', started);
    ok(ev.length === 1 && ev[0].sent.includes(TO), 'alert sent once');
    await dash('POST', '/api/alerts/check', {});
    ev = await events('backup', 'problem', started);
    ok(ev.length === 1, 'not sent again on the next check (no flood)');
    await db.query(`INSERT INTO hse_platform.backup_runs (kind, ok, message) VALUES ('daily', true, 'hse-test: ok')`);
    r = await dash('POST', '/api/alerts/check', {});
    ok(!r.json?.problems?.some((x) => x.key === 'backup'), 'next good backup: problem gone');
    ok((await events('backup', 'resolved', started)).length === 1, '"fixed" message sent');

    section('Alerts · HTTPS certificate and point-in-time backup');
    certBefore = (await db.query(`SELECT value FROM hse_platform.checks WHERE name = 'tls_cert'`)).rows[0]?.value ?? null;
    await db.query(
      `INSERT INTO hse_platform.checks (name, value) VALUES ('tls_cert', jsonb_build_object('domain', 'api.hse-test.invalid', 'expires_at', now() + interval '3 days'))
       ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`,
    );
    await db.query(`INSERT INTO hse_platform.backup_runs (kind, ok, message) VALUES ('pitr', false, 'hse-test: repo not reachable')`);
    r = await dash('POST', '/api/alerts/check', {});
    const keys = (r.json?.problems ?? []).map((x) => x.key);
    ok(keys.includes('cert'), `certificate expiring soon flagged ("${r.json?.problems?.find((x) => x.key === 'cert')?.title}")`);
    ok(keys.includes('pitr'), 'failed point-in-time backup flagged');
    ev = (await db.query(`SELECT count(*)::int AS n FROM hse_dashboard.alert_events WHERE kind = 'problem' AND key IN ('cert','pitr') AND at >= $1`, [started])).rows[0].n;
    ok(ev === ['cert', 'pitr'].filter((k) => !realBefore.includes(k)).length, 'both alerted');

    section('Alerts · turned off');
    await dash('PUT', '/api/alerts', { ...base, enabled: false, emails: [TO] });
    await db.query(`INSERT INTO hse_platform.backup_runs (kind, ok, message) VALUES ('daily', false, 'hse-test: off')`);
    r = await dash('POST', '/api/alerts/check', {});
    ok(r.json?.problems?.some((x) => x.key === 'backup'), 'problems still shown on the page');
    ok((await events('backup', 'problem', started)).length === 1, 'but nothing is sent');
  } finally {
    // put everything back (alerts off while the test problems are cleared, so nobody real is told "fixed")
    await dash('PUT', '/api/alerts', { ...base, enabled: false });
    await db.query(`DELETE FROM hse_platform.backup_runs WHERE message LIKE 'hse-test:%'`);
    if (certBefore) await db.query(`UPDATE hse_platform.checks SET value = $1 WHERE name = 'tls_cert'`, [certBefore]);
    else await db.query(`DELETE FROM hse_platform.checks WHERE name = 'tls_cert'`);
    await dash('POST', '/api/alerts/check', {});
    await db.query(`DELETE FROM hse_dashboard.alert_events WHERE (sent LIKE $1 OR kind = 'test') AND at >= $2`, [`%${TO}%`, started]);
    if (original) await dash('PUT', '/api/alerts', original);
    const left = (await db.query(`SELECT key FROM hse_dashboard.alert_state WHERE key IN ('cert','pitr','backup')`)).rows.map((x) => x.key);
    ok(left.every((k) => realBefore.includes(k)), 'test problems cleared, settings restored');
  }
}
