// Settings → Admins: invite with a one-time link, password link for another admin, turn off their 2-step,
// remove; every change asks for your own password; links work once.
import { hash } from '@node-rs/argon2';
import { TEST_DOMAIN, db, dash, ok, section, uniq } from './lib.mjs';

const cookieOf = (r) => /hse_session=([^;]+)/.exec([].concat(r.headers['set-cookie'] ?? []).join(';'))?.[1] ?? null;

export default async function () {
  const id = uniq();
  const me = `hse-test-adm-me-${id}@${TEST_DOMAIN}`;
  const pw = 'Test-admin-password-1';
  await db.query(`INSERT INTO hse_dashboard.admins (email, password_hash) VALUES ($1, $2)`, [me, await hash(pw)]);
  const c = cookieOf(await dash('POST', '/api/login', { email: me, password: pw }, { cookie: null }));
  const as = (method, path, body) => dash(method, path, body, { cookie: c });

  section('Admins · list and invite');
  let r = await as('GET', '/api/admins');
  ok(r.status === 200 && r.json.admins.some((a) => a.email === me && a.you), 'list shows admins, you marked');
  ok((await dash('GET', '/api/admins', undefined, { cookie: null })).status === 401, 'needs a dashboard sign-in');

  const newEmail = `hse-test-adm-new-${id}@${TEST_DOMAIN}`;
  r = await as('POST', '/api/admins/invite', { email: newEmail, password: 'wrong-password-123' });
  ok(r.status === 400, 'invite refused with a wrong password');
  r = await as('POST', '/api/admins/invite', { email: me, password: pw });
  ok(r.status === 400, 'an existing admin can’t be invited');
  r = await as('POST', '/api/admins/invite', { email: newEmail, password: pw });
  const invite = r.json?.token;
  ok(r.status === 200 && invite?.length >= 40, 'invite link made');
  const stored = (await db.query(`SELECT token_hash FROM hse_dashboard.admin_links WHERE email = $1`, [newEmail])).rows[0];
  ok(stored && !stored.token_hash.includes(invite), 'only a hash of the link is stored');
  ok((await as('GET', '/api/admins')).json.links.some((l) => l.email === newEmail && l.kind === 'invite'), 'open link listed');

  section('Admins · joining with the link');
  r = await dash('POST', '/api/join/check', { token: invite }, { cookie: null });
  ok(r.status === 200 && r.json.kind === 'invite' && r.json.email === newEmail, 'link opens without signing in (shows the email)');
  r = await dash('POST', '/api/join', { token: invite, password: 'short' }, { cookie: null });
  ok(r.status === 400, 'short password refused (link still works)');
  r = await dash('POST', '/api/join', { token: invite, password: 'New-admin-password-1' }, { cookie: null });
  const c2 = cookieOf(r);
  ok(r.status === 200 && r.json.signedIn && c2, 'new admin created and signed in');
  ok((await dash('GET', '/api/account', undefined, { cookie: c2 })).json?.email === newEmail, 'the new admin can use the dashboard');
  r = await dash('POST', '/api/join', { token: invite, password: 'New-admin-password-1' }, { cookie: null });
  ok(r.status === 400, 'the link works only once');
  ok((await dash('POST', '/api/join/check', { token: 'x'.repeat(43) }, { cookie: null })).status === 400, 'a made-up link is refused');

  section('Admins · password link, 2-step off, remove');
  const other = (await as('GET', '/api/admins')).json.admins.find((a) => a.email === newEmail);
  const self = (await as('GET', '/api/admins')).json.admins.find((a) => a.you);
  ok((await as('POST', `/api/admins/${self.id}/remove`, { password: pw })).status === 400, 'you can’t remove yourself here');
  r = await as('POST', `/api/admins/${other.id}/reset-link`, { password: pw });
  const reset = r.json?.token;
  ok(r.status === 200 && reset, 'password link made for another admin');
  await db.query(`UPDATE hse_dashboard.admins SET totp_enabled_at = now(), totp_secret_enc = 'x' WHERE id = $1`, [other.id]);
  r = await dash('POST', '/api/join', { token: reset, password: 'Reset-admin-password-2' }, { cookie: null });
  ok(r.status === 200 && r.json.signedIn === false && !cookieOf(r), 'with 2-step on: password set, but they still sign in with their code');
  ok((await dash('GET', '/api/account', undefined, { cookie: c2 })).status === 401, 'their old sessions ended');
  r = await as('POST', `/api/admins/${other.id}/2step-off`, { password: pw });
  const after = (await db.query(`SELECT totp_enabled_at, totp_secret_enc FROM hse_dashboard.admins WHERE id = $1`, [other.id])).rows[0];
  ok(r.status === 200 && !after.totp_enabled_at && !after.totp_secret_enc, 'their 2-step turned off (lost phone)');
  r = await dash('POST', '/api/login', { email: newEmail, password: 'Reset-admin-password-2' }, { cookie: null });
  ok(r.status === 200 && cookieOf(r), 'they sign in with the new password');
  r = await as('POST', `/api/admins/${other.id}/remove`, { password: 'wrong-password-123' });
  ok(r.status === 400, 'remove refused with a wrong password');
  // things they made that could let them back in
  const c3 = cookieOf(await dash('POST', '/api/login', { email: newEmail, password: 'Reset-admin-password-2' }, { cookie: null }));
  const theirLink = (await dash('POST', '/api/admins/invite', { email: `hse-test-adm-back-${id}@${TEST_DOMAIN}`, password: 'Reset-admin-password-2' }, { cookie: c3 })).json?.token;
  const aiKey = (await db.query(`INSERT INTO hse_dashboard.ai_keys (name, token_hash, created_by) VALUES ($1, $1, $2) RETURNING id`, [`hse-test-ai-${id}`, other.id])).rows[0].id;
  r = await as('POST', `/api/admins/${other.id}/remove`, { password: pw });
  ok(r.status === 200 && !(await db.query(`SELECT 1 FROM hse_dashboard.admins WHERE id = $1`, [other.id])).rows.length, 'admin removed');
  ok(theirLink && (await dash('POST', '/api/join/check', { token: theirLink }, { cookie: null })).status === 400, 'an invite link they made stops working');
  ok((await db.query(`SELECT revoked_at FROM hse_dashboard.ai_keys WHERE id = $1`, [aiKey])).rows[0]?.revoked_at, 'their AI assistant keys stop working');
  await db.query(`DELETE FROM hse_dashboard.ai_keys WHERE id = $1`, [aiKey]);
  section('Admins · two removing each other');
  const pair = [];
  for (const n of ['a', 'b']) {
    const email = `hse-test-adm-${n}-${id}@${TEST_DOMAIN}`;
    const row = (await db.query(`INSERT INTO hse_dashboard.admins (email, password_hash) VALUES ($1, $2) RETURNING id`, [email, await hash(pw)])).rows[0];
    pair.push({ id: row.id, cookie: cookieOf(await dash('POST', '/api/login', { email, password: pw }, { cookie: null })) });
  }
  const both = await Promise.all(pair.map((a, i) => dash('POST', `/api/admins/${pair[1 - i].id}/remove`, { password: pw }, { cookie: a.cookie })));
  const stay = (await db.query(`SELECT id FROM hse_dashboard.admins WHERE id = ANY($1)`, [pair.map((a) => a.id)])).rows;
  ok(stay.length === 1 && both.filter((x) => x.status === 200).length === 1, `at the same moment: one stays (${both.map((x) => x.status)})`);
  await db.query(`DELETE FROM hse_dashboard.admins WHERE id = ANY($1)`, [pair.map((a) => a.id)]);

  section('Admins · delete your own account');
  {
    const email = `hse-test-adm-self-${id}@${TEST_DOMAIN}`;
    const row = (await db.query(`INSERT INTO hse_dashboard.admins (email, password_hash) VALUES ($1, $2) RETURNING id`, [email, await hash(pw)])).rows[0];
    const sc = cookieOf(await dash('POST', '/api/login', { email, password: pw }, { cookie: null }));
    const link = (await dash('POST', '/api/admins/invite', { email: `hse-test-adm-selfinv-${id}@${TEST_DOMAIN}`, password: pw }, { cookie: sc })).json?.token;
    const key = (await db.query(`INSERT INTO hse_dashboard.ai_keys (name, token_hash, created_by) VALUES ($1, $1, $2) RETURNING id`, [`hse-test-ai-self-${id}`, row.id])).rows[0].id;
    ok((await dash('POST', '/api/account/delete', { password: 'wrong-password-123' }, { cookie: sc })).status === 400, 'refused with a wrong password');
    ok((await dash('POST', '/api/account/delete', { password: pw }, { cookie: null })).status === 401, 'needs a dashboard sign-in');
    r = await dash('POST', '/api/account/delete', { password: pw }, { cookie: sc });
    ok(r.status === 200 && !(await db.query(`SELECT 1 FROM hse_dashboard.admins WHERE id = $1`, [row.id])).rows.length, 'your account is deleted');
    ok((await dash('GET', '/api/account', undefined, { cookie: sc })).status === 401, 'you are signed out');
    ok(link && (await dash('POST', '/api/join/check', { token: link }, { cookie: null })).status === 400, 'invite links you made stop working');
    ok((await db.query(`SELECT revoked_at FROM hse_dashboard.ai_keys WHERE id = $1`, [key])).rows[0]?.revoked_at, 'your AI assistant keys stop working');
    ok((await db.query(`SELECT 1 FROM hse_dashboard.activity WHERE action = 'admin_deleted_own_account' AND target = $1`, [email])).rows.length === 1, 'it is in the activity log');
    ok((await as('GET', '/api/account')).status === 200, 'the other admins keep working');
    await db.query(`DELETE FROM hse_dashboard.ai_keys WHERE id = $1`, [key]);
  }

  const ghost = '00000000-0000-4000-8000-000000000000';
  r = await as('DELETE', `/api/users/${ghost}`);
  ok(r.status >= 400 && !(await db.query(`SELECT 1 FROM hse_dashboard.activity WHERE target = $1 AND action = 'user_deleted'`, [ghost])).rows.length, `something that failed is not in the activity log (${r.status})`);

  const acts = (await db.query(`SELECT action FROM hse_dashboard.activity WHERE target = $1`, [newEmail])).rows.map((x) => x.action);
  ok(['admin_invited', 'admin_joined', 'admin_reset_link', 'admin_password_reset', 'admin_2step_turned_off', 'admin_removed'].every((a) => acts.includes(a)), 'every step is in the activity log');
}
