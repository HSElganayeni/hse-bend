// Spam protection (CAPTCHA): off by default; ALTCHA puzzle served and checked by HSE Auth;
// sign-up / sign-in / email codes / password reset refused without a valid, unused token.
import { createHash } from 'node:crypto';
import { client, dash, env, makeUser, ok, section, sleep, testEmail } from './lib.mjs';

/** Solves an ALTCHA challenge like the widget does; returns the token (base64 JSON). */
function solve(c) {
  for (let n = 0; n <= c.maxnumber; n++) {
    if (createHash('sha256').update(c.salt + n).digest('hex') === c.challenge) {
      return Buffer.from(JSON.stringify({ algorithm: c.algorithm, challenge: c.challenge, number: n, salt: c.salt, signature: c.signature })).toString('base64');
    }
  }
  return null;
}
const challenge = async () => {
  await sleep(220);
  const r = await fetch(`${env.url}/auth/v1/captcha/challenge`); // no API key: the gateway lets it through
  return { status: r.status, json: await r.json().catch(() => null) };
};
const errCode = (r) => r.error?.code ?? r.error?.error_code ?? null;

export default async function () {
  section('Spam protection · settings');
  let r = await dash('GET', '/api/auth-settings');
  const original = r.json?.captcha;
  ok(original && 'provider' in original && !('secret' in original), 'settings readable, secret never sent to the browser');

  try {
    r = await dash('PUT', '/api/auth-settings/captcha', { provider: 'turnstile', site_key: '', altcha_difficulty: 50000 });
    ok(r.status === 400, 'Turnstile without keys refused (would block every sign-in)');
    r = await dash('PUT', '/api/auth-settings/captcha', { provider: 'magic', altcha_difficulty: 50000 });
    ok(r.status === 400, 'unknown provider refused');

    r = await dash('PUT', '/api/auth-settings/captcha', { provider: 'off', site_key: '', altcha_difficulty: 50000 });
    let c = await challenge();
    ok(c.status === 400, 'off: no puzzle handed out');
    const user = await makeUser('captcha', 'Test-password-1');
    let s = await client().auth.signInWithPassword({ email: user.email, password: 'Test-password-1' });
    ok(!s.error && s.data.session, 'off: sign-in works without a token');

    section('Spam protection · ALTCHA (runs on this server)');
    r = await dash('PUT', '/api/auth-settings/captcha', { provider: 'altcha', site_key: '', altcha_difficulty: 5000 });
    ok(r.status === 200 && r.json?.captcha?.provider === 'altcha', 'turned on');
    const st = await (await fetch(`${env.url}/auth/v1/settings`, { headers: { apikey: env.anon } })).json();
    ok(st.captcha?.provider === 'altcha', 'apps can see that protection is on (/auth/v1/settings)');

    s = await client().auth.signInWithPassword({ email: user.email, password: 'Test-password-1' });
    ok(errCode(s) === 'captcha_failed', `sign-in without a token refused (${errCode(s)})`);
    s = await client().auth.signUp({ email: testEmail('captcha'), password: 'Test-password-1' });
    ok(errCode(s) === 'captcha_failed', 'sign-up without a token refused');
    s = await client().auth.signInWithOtp({ email: user.email });
    ok(errCode(s) === 'captcha_failed', 'email code without a token refused');
    s = await client().auth.resetPasswordForEmail(user.email);
    ok(errCode(s) === 'captcha_failed', 'password reset without a token refused');

    c = await challenge();
    ok(c.status === 200 && c.json?.algorithm === 'SHA-256' && c.json?.signature, 'puzzle handed out without an API key');
    const t0 = Date.now();
    const token = solve(c.json);
    ok(!!token, `solved like the app would (${Date.now() - t0} ms)`);

    s = await client().auth.signInWithPassword({ email: user.email, password: 'Test-password-1', options: { captchaToken: token } });
    ok(!s.error && s.data.session, 'sign-in with a solved puzzle works');
    s = await client().auth.signInWithPassword({ email: user.email, password: 'Test-password-1', options: { captchaToken: token } });
    ok(errCode(s) === 'captcha_failed' && /already used/.test(s.error?.message ?? ''), 'the same solution works only once');

    // forged: change the number (wrong solution) / change the challenge (bad signature)
    const c2 = (await challenge()).json;
    const good = JSON.parse(Buffer.from(solve(c2), 'base64').toString());
    const wrong = Buffer.from(JSON.stringify({ ...good, number: good.number + 1 })).toString('base64');
    s = await client().auth.signInWithPassword({ email: user.email, password: 'Test-password-1', options: { captchaToken: wrong } });
    ok(errCode(s) === 'captcha_failed', 'wrong solution refused');
    const forged = Buffer.from(JSON.stringify({ ...good, challenge: createHash('sha256').update('x').digest('hex') })).toString('base64');
    s = await client().auth.signInWithPassword({ email: user.email, password: 'Test-password-1', options: { captchaToken: forged } });
    ok(errCode(s) === 'captcha_failed' && /signature/.test(s.error?.message ?? ''), 'home-made puzzle refused (signature)');
    s = await client().auth.signInWithPassword({ email: user.email, password: 'Test-password-1', options: { captchaToken: 'garbage' } });
    ok(errCode(s) === 'captcha_failed', 'garbage token refused');

    // the password reset works with a token (always answers the same, so only "not refused" is checked)
    s = await client().auth.resetPasswordForEmail(user.email, { captchaToken: solve((await challenge()).json) });
    ok(!s.error, 'password reset with a solved puzzle accepted');
  } finally {
    // put the project's own setting back, whatever happened
    if (original) {
      const back = { provider: original.provider, site_key: original.site_key ?? '', altcha_difficulty: original.altcha_difficulty ?? 50000 };
      r = await dash('PUT', '/api/auth-settings/captcha', back);
      ok(r.status === 200 && r.json?.captcha?.provider === original.provider, `setting restored (${original.provider})`);
    }
  }
}
