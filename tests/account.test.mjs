// Dashboard admins: 2-step sign-in (authenticator app codes, one use each), recovery codes,
// turning it off, changing the password, other browsers signed out.
import { createHash, createHmac } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { TEST_DOMAIN, db, dash, ok, section, uniq } from './lib.mjs';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function totp(secret, step) {
  let bits = 0;
  let value = 0;
  const key = [];
  for (const ch of secret) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      key.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const h = createHmac('sha1', Buffer.from(key)).update(msg).digest();
  const off = h[h.length - 1] & 15;
  return String((h.readUInt32BE(off) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
const now = () => Math.floor(Date.now() / 30_000);
const cookieOf = (r) => /hse_session=([^;]+)/.exec([].concat(r.headers['set-cookie'] ?? []).join(';'))?.[1] ?? null;

export default async function () {
  const email = `hse-test-admin2-${uniq()}@${TEST_DOMAIN}`;
  let password = 'Test-admin-password-1';
  await db.query(`INSERT INTO hse_dashboard.admins (email, password_hash) VALUES ($1, $2)`, [email, await hash(password)]);
  const login = (pw = password) => dash('POST', '/api/login', { email, password: pw }, { cookie: null });

  section('Dashboard · 2-step sign-in');
  let r = await login();
  const c1 = cookieOf(r);
  const c2 = cookieOf(await login()); // a second browser
  ok(r.status === 200 && c1 && c2, 'password sign-in (2-step off)');

  const setup = await dash('POST', '/api/account/2step/setup', {}, { cookie: c1 });
  const secret = setup.json?.secret;
  ok(/^[A-Z2-7]{32}$/.test(secret ?? '') && setup.json?.qr?.startsWith('<svg') && setup.json?.uri?.startsWith('otpauth://totp/'), 'set-up gives a QR code and a key');
  r = await dash('POST', '/api/account/2step/enable', { code: '000000' === totp(secret, now()) ? '111111' : '000000' }, { cookie: c1 });
  ok(r.status === 400, 'wrong code: not turned on');
  const stepUsed = now();
  r = await dash('POST', '/api/account/2step/enable', { code: totp(secret, stepUsed) }, { cookie: c1 });
  const recovery = r.json?.recoveryCodes ?? [];
  ok(r.status === 200 && recovery.length === 10, 'turned on: 10 recovery codes shown once');
  const row = (await db.query('SELECT totp_secret_enc, recovery_codes FROM hse_dashboard.admins WHERE email = $1', [email])).rows[0];
  ok(row.totp_secret_enc && !row.totp_secret_enc.includes(secret) && !row.recovery_codes.includes(recovery[0]), 'key encrypted, recovery codes stored only as hashes');
  ok((await dash('GET', '/api/account', undefined, { cookie: c2 })).status === 401, 'other browsers were signed out');
  ok((await dash('GET', '/api/account', undefined, { cookie: c1 })).json?.twoStep === true, 'this browser stays signed in');

  r = await login();
  const ticket = r.json?.ticket;
  ok(r.status === 200 && r.json?.twoStep === true && ticket && !cookieOf(r), 'password alone no longer signs in (asks for the code)');
  r = await dash('POST', '/api/login/2step', { ticket, code: totp(secret, stepUsed) }, { cookie: null });
  ok(r.status === 400 && !cookieOf(r), 'a code that was already used is refused');
  r = await dash('POST', '/api/login/2step', { ticket, code: totp(secret, now() + 1) }, { cookie: null });
  const c3 = cookieOf(r);
  ok(r.status === 200 && c3, 'new code from the app: signed in');

  r = await login();
  r = await dash('POST', '/api/login/2step', { ticket: r.json.ticket, code: recovery[0] }, { cookie: null });
  ok(r.status === 200 && r.json?.usedRecoveryCode === true, 'a recovery code signs in');
  r = await login();
  r = await dash('POST', '/api/login/2step', { ticket: r.json.ticket, code: recovery[0] }, { cookie: null });
  ok(r.status === 400, '…but only once');

  r = await login();
  const t2 = r.json.ticket;
  for (let i = 0; i < 5; i++) await dash('POST', '/api/login/2step', { ticket: t2, code: '12345a' }, { cookie: null });
  const gone = await db.query('SELECT 1 FROM hse_dashboard.login_challenges WHERE token_hash = $1', [createHash('sha256').update(t2).digest('hex')]);
  r = await dash('POST', '/api/login/2step', { ticket: t2, code: totp(secret, now() + 1) }, { cookie: null });
  ok((gone.rowCount === 0 || r.status === 429) && r.status >= 400 && !cookieOf(r), `after 5 wrong codes: blocked (${r.status})`);

  section('Dashboard · account');
  r = await dash('POST', '/api/account/2step/disable', { password: 'wrong-password-123', code: recovery[1] }, { cookie: c3 });
  ok(r.status === 400, 'turning 2-step off needs the password');
  r = await dash('POST', '/api/account/password', { current: 'nope-nope-nope', password: 'Another-password-2' }, { cookie: c3 });
  ok(r.status === 400, 'changing the password needs the current one');
  r = await dash('POST', '/api/account/password', { current: password, password: 'short' }, { cookie: c3 });
  ok(r.status === 400, 'new password must be long enough');
  r = await dash('POST', '/api/account/password', { current: password, password: 'Another-password-2' }, { cookie: c3 });
  const old = password;
  password = 'Another-password-2';
  ok(r.status === 200 && (await login(old)).status === 400 && (await login()).json?.twoStep === true, 'password changed: old one refused, new one works');
  r = await dash('POST', '/api/account/2step/disable', { password, code: recovery[1] }, { cookie: c3 });
  ok(r.status === 200 && cookieOf(await login()), 'turned off (password + recovery code): password signs in again');
  const issues = (await dash('GET', '/api/security-check')).json?.issues ?? [];
  ok(issues.some((i) => /2-step/.test(i.problem) && i.object.includes(email)), 'Security check lists admins without 2-step');

  section('Inside the HSE BEnd app');
  // The app adds window.hseApp; the dashboard then shows a way back to the app's server list and
  // the app's "saved to Downloads" notes. In a browser nothing changes (no window.hseApp).
  const page = await dash('GET', '/', undefined, { cookie: null });
  const js = /src="(\/assets\/[^"]+\.js)"/.exec(page.text)?.[1];
  const bundle = js ? (await dash('GET', js, undefined, { cookie: null })).text : '';
  ok(bundle.includes('hse-app:download') && bundle.includes('hseApp') && bundle.includes('Open the server list'), 'dashboard has the app shell (Settings → Servers button, download notes)');
  ok(bundle.includes('hselganayeni.com/privacy'), 'About links to the privacy policy (the app stores ask for it)');
  ok(bundle.includes("What's inside") && bundle.includes('Built with open source') && bundle.includes('pgBackRest'), "About has What's inside and the open-source credits");
  ok(bundle.includes('Refresh: load this page'), 'top bar has Refresh');
}
