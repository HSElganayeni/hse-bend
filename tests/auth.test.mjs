// Auth: sign-up/in, password-change rules, re-authentication, recovery, 2-step (email and
// authenticator app), email change, refresh race,
// email validation, and that secret tokens never reach the gateway log.
import { claims, client, dash, db, env, knownEmailCode, knownMfaCode, makeUser, ok, paced, section, sleep, testEmail, totpCode, userToken } from './lib.mjs';

const raw = (path, token, init = {}) =>
  paced(env.url + path, {
    ...init,
    headers: { apikey: env.anon, authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers || {}) },
  });
const ageSession = (token, secs) =>
  db.query(
    `UPDATE auth.sessions SET amr = jsonb_build_array(jsonb_build_object('method','password','timestamp', extract(epoch from now())::bigint - $2)) WHERE id = $1`,
    [claims(token).session_id, secs],
  );

export default async function () {
  section('Auth · sign-up, sign-in');
  const signup = await client().auth.signUp({ email: testEmail('signup'), password: 'Test-password-1' });
  ok(!signup.error && signup.data.user, `sign-up works (${signup.error?.message ?? 'ok'})`);
  // FlutterFlow takes a user without it as "not signed in" and stops the sign-up there
  ok(!signup.data.session || !!signup.data.user?.last_sign_in_at, 'a sign-up that signs in says when (last_sign_in_at)');
  const u = await makeUser('auth');
  const c = client();
  let r = await c.auth.signInWithPassword({ email: u.email, password: 'wrong-password-1' });
  ok(r.error?.code === 'invalid_credentials', 'wrong password refused');
  r = await c.auth.signInWithPassword({ email: u.email, password: u.password });
  ok(!!r.data.session, 'sign-in works');
  ok((await c.auth.getUser()).data.user?.email === u.email, 'getUser works');
  // a new password from the dashboard: the old one and the open sessions stop working
  const np = await makeUser('newpass');
  const npc = client();
  await npc.auth.signInWithPassword({ email: np.email, password: np.password });
  r = await dash('PUT', `/api/users/${np.id}`, { password: 'Another-password-2' });
  ok(r.status === 200 && !JSON.stringify(r.json).includes('password'), `dashboard sets a new password (${r.status})`);
  ok(!!(await npc.auth.getUser()).error, 'they are signed out');
  ok(!!(await client().auth.signInWithPassword({ email: np.email, password: np.password })).error, 'the old password stops working');
  ok(!!(await client().auth.signInWithPassword({ email: np.email, password: 'Another-password-2' })).data.session, 'the new one works');

  section('Auth · changing the password');
  r = await c.auth.updateUser({ password: 'Test-password-2' });
  ok(!r.error, 'recent sign-in → allowed');
  await ageSession((await c.auth.getSession()).data.session.access_token, 2 * 3600);
  r = await c.auth.updateUser({ password: 'Test-password-3' });
  ok(r.error?.code === 'reauthentication_needed', `sign-in 2 h ago → "reauthentication_needed" (${r.error?.code})`);
  r = await c.auth.reauthenticate();
  ok(!r.error, 'reauthenticate() sends a code');
  const nonce = await knownEmailCode(u.id, 'reauthentication');
  r = await c.auth.updateUser({ password: 'Test-password-3', nonce: '000000' });
  ok(r.error?.code === 'reauthentication_not_valid', 'wrong code refused');
  r = await c.auth.updateUser({ password: 'Test-password-3', nonce });
  ok(!r.error, 'right code → password changed');
  r = await c.auth.updateUser({ password: 'Test-password-4', nonce });
  ok(r.error?.code === 'reauthentication_not_valid', 'a code works only once');
  r = await client().auth.signInWithPassword({ email: u.email, password: 'Test-password-3' });
  ok(!!r.data.session, 'new password works');
  const v = await paced(`${env.url}/auth/v1/verify`, {
    method: 'POST',
    headers: { apikey: env.anon, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'email', email: u.email, token: nonce }),
  });
  ok(v.status >= 400, 'a re-auth code cannot be used to sign in');

  section('Auth · password reset');
  const rc = client();
  await rc.auth.resetPasswordForEmail(u.email);
  await sleep(400);
  const rcode = await knownEmailCode(u.id, 'recovery');
  r = await rc.auth.verifyOtp({ email: u.email, token: rcode, type: 'recovery' });
  ok(!!r.data.session, 'reset code → session');
  r = await rc.auth.updateUser({ password: 'Test-password-5' });
  ok(!r.error, 'new password set from the reset session');

  section('Auth · 2-step verification');
  const m = client();
  r = await m.auth.signInWithPassword({ email: u.email, password: 'Test-password-5' });
  const tok = r.data.session.access_token;
  const f = await (await raw('/auth/v1/factors', tok, { method: 'POST', body: JSON.stringify({ factor_type: 'email' }) })).json();
  const ch = await (await raw(`/auth/v1/factors/${f.id}/challenge`, tok, { method: 'POST' })).json();
  const mcode = await knownMfaCode(f.id, ch.id);
  const verified = await raw(`/auth/v1/factors/${f.id}/verify`, tok, { method: 'POST', body: JSON.stringify({ challenge_id: ch.id, code: mcode }) });
  const aal2 = await verified.json();
  ok(verified.ok && claims(aal2.access_token).aal === 'aal2', '2-step on, session upgraded to aal2');
  const m2 = client();
  await m2.auth.signInWithPassword({ email: u.email, password: 'Test-password-5' });
  r = await m2.auth.updateUser({ password: 'Test-password-6' });
  ok(r.error?.code === 'insufficient_aal', `password change without 2-step → refused (${r.error?.code})`);
  const put = await raw('/auth/v1/user', aal2.access_token, { method: 'PUT', body: JSON.stringify({ password: 'Test-password-6' }) });
  ok(put.ok, 'password change with 2-step → allowed');

  section('Auth · 2-step with an authenticator app (TOTP)');
  {
    // sessions from userToken(): password sign-in is rate limited per IP
    const tu = await makeUser('totp');
    const tok1 = await userToken(tu);
    const post = (path, token, body) => raw(path, token, { method: 'POST', body: JSON.stringify(body ?? {}) });
    const enr = await post('/auth/v1/factors', tok1, { factor_type: 'totp', friendly_name: 'Phone' });
    const en = await enr.json();
    ok(enr.ok && en.type === 'totp' && en.totp?.secret && en.totp.qr_code.startsWith('data:image/svg+xml') && en.totp.uri.startsWith('otpauth://totp/'), `enroll → secret, QR code, link (${enr.status})`);
    const fid = en.id;
    const { rows: st } = await db.query('SELECT secret_enc FROM auth.mfa_factors WHERE id = $1', [fid]);
    ok(st[0]?.secret_enc && !st[0].secret_enc.includes(en.totp.secret), 'the secret is stored encrypted');
    const tryCode = async (token, code) => {
      const ch = await (await post(`/auth/v1/factors/${fid}/challenge`, token)).json();
      return post(`/auth/v1/factors/${fid}/verify`, token, { challenge_id: ch.id, code });
    };
    let vr = await tryCode(tok1, '000000');
    ok(vr.status === 422, `wrong code refused (${vr.status})`);
    const now = totpCode(en.totp.secret);
    vr = await tryCode(tok1, now);
    const s2 = await vr.json();
    ok(vr.ok && claims(s2.access_token).aal === 'aal2', `right code → on, aal2 (${vr.status})`);
    ok(claims(s2.access_token).amr?.some((x) => x.method === 'totp'), 'amr says "totp"');
    const tok2 = await userToken(tu); // another device, password only
    vr = await tryCode(tok2, now);
    ok(vr.status === 422, 'the same code can\'t be used twice');
    const me = await (await raw('/auth/v1/user', tok2)).json();
    ok(me.factors?.length === 1 && me.factors[0].factor_type === 'totp' && me.factors[0].status === 'verified', 'the user shows the factor');
    const ce = await raw('/auth/v1/user', tok2, { method: 'PUT', body: JSON.stringify({ email: testEmail('totp-new') }) });
    ok((await ce.json()).error_code === 'insufficient_aal', 'email change without the second step → refused');
    const un = await raw(`/auth/v1/factors/${fid}`, s2.access_token, { method: 'DELETE' });
    ok(un.ok, 'turn off works (from an aal2 session)');
    await db.query('DELETE FROM auth.users WHERE id = $1', [tu.id]);
  }

  section('Auth · changing the email');
  {
    const eu = await makeUser('chg');
    const etok = await userToken(eu);
    const put = (token, body) => raw('/auth/v1/user', token, { method: 'PUT', body: JSON.stringify(body) });
    const other = await makeUser('chg-taken');
    let er = await put(etok, { email: other.email });
    ok((await er.json()).error_code === 'email_exists', 'address of another user → refused');
    er = await put(etok, { email: other.email, data: { nick: 'should-not-save' } });
    const { rows: md } = await db.query('SELECT raw_user_meta_data FROM auth.users WHERE id = $1', [eu.id]);
    ok(!er.ok && md[0].raw_user_meta_data.nick === undefined, 'a refused email change saves nothing else either');
    const newEmail = testEmail('chg-new');
    er = await put(etok, { email: newEmail });
    const eb = await er.json();
    ok(er.ok && eb.email === eu.email && eb.new_email === newEmail, 'request → email unchanged until confirmed, new_email shown');
    const cNew = await knownEmailCode(eu.id, 'email_change_new');
    const cCur = await knownEmailCode(eu.id, 'email_change_current');
    ok(cNew && cCur, 'codes sent to both the new and the current address');
    const vr = (body) =>
      paced(`${env.url}/auth/v1/verify`, { method: 'POST', headers: { apikey: env.anon, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    let v1 = await vr({ type: 'email_change', email: newEmail, token: '000000' });
    ok(v1.status === 403, 'wrong code refused');
    v1 = await vr({ type: 'email_change', email: newEmail, token: cNew });
    const half = await v1.json();
    ok(v1.ok && half.msg && !half.access_token, 'first confirmation → "confirm the other email" message');
    let { rows: uu } = await db.query('SELECT email FROM auth.users WHERE id = $1', [eu.id]);
    ok(uu[0].email === eu.email, 'still the old email after one confirmation');
    const v2 = await vr({ type: 'email_change', email: eu.email, token: cCur });
    const done = await v2.json();
    ok(v2.ok && done.user?.email === newEmail && done.access_token, 'second confirmation → email changed, signed in');
    ({ rows: uu } = await db.query('SELECT email, email_change FROM auth.users WHERE id = $1', [eu.id]));
    ok(uu[0].email === newEmail && uu[0].email_change === null, 'database has the new email');
    const si = await client().auth.signInWithPassword({ email: newEmail, password: eu.password });
    ok(!!si.data.session, 'sign-in with the new email works');
    const old = await client().auth.signInWithPassword({ email: eu.email, password: eu.password });
    ok(!!old.error, 'old email no longer signs in');
    // a newer request cancels the older one's codes
    const etok2 = done.access_token;
    await put(etok2, { email: testEmail('chg-a') });
    const firstCode = await knownEmailCode(eu.id, 'email_change_current');
    await put(etok2, { email: testEmail('chg-b') });
    const oldLink = await vr({ type: 'email_change', email: newEmail, token: firstCode });
    ok(oldLink.status === 403, 'a newer request cancels the older one');
    // the one-click link (GET /verify): first link → back to the app with "confirm the other email"
    const linkTok = 'hse-test-link-' + Date.now() + '-abcdefghij';
    await db.query(
      `UPDATE auth.one_time_tokens SET token_hash = encode(sha256(convert_to($2, 'UTF8')), 'hex')
       WHERE id = (SELECT id FROM auth.one_time_tokens WHERE user_id = $1 AND token_type = 'email_change_new' AND used_at IS NULL ORDER BY created_at DESC LIMIT 1)`,
      [eu.id, linkTok],
    );
    const gl = await paced(`${env.url}/auth/v1/verify?type=email_change&token=${linkTok}`, { redirect: 'manual', headers: { apikey: env.anon } });
    ok(gl.status === 303 || gl.status === 302 ? /message=/.test(gl.headers.get('location') ?? '') : false, `one-click link works (${gl.status} ${(gl.headers.get('location') ?? '').split('#')[1]?.match(/error_code=[^&]*/)?.[0] ?? ''})`);
    // an admin can set the address directly
    const admEmail = testEmail('chg-admin');
    const adm = await paced(`${env.url}/auth/v1/admin/users/${eu.id}`, {
      method: 'PUT',
      headers: { apikey: env.service, authorization: `Bearer ${env.service}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: admEmail, email_confirm: true }),
    });
    const au = await adm.json();
    ok(adm.ok && au.email === admEmail && au.email_confirmed_at && !au.new_email, 'admin sets the email directly');
    const ad2 = await paced(`${env.url}/auth/v1/admin/users/${eu.id}`, {
      method: 'PUT',
      headers: { apikey: env.service, authorization: `Bearer ${env.service}`, 'content-type': 'application/json' },
      body: JSON.stringify({ email: other.email }),
    });
    ok(ad2.status === 422, 'admin: address of another user → refused');
    await db.query('DELETE FROM auth.users WHERE id = ANY($1)', [[eu.id, other.id]]);
  }

  section('Auth · refresh tokens');
  const rr = client();
  r = await rr.auth.signInWithPassword({ email: u.email, password: 'Test-password-6' });
  const rt = r.data.session.refresh_token;
  const refresh = (t) =>
    fetch(`${env.url}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: { apikey: env.anon, 'content-type': 'application/json' },
      body: JSON.stringify({ refresh_token: t }),
    });
  const [a, b] = await Promise.all([refresh(rt), refresh(rt)]);
  const ja = await a.json();
  const jb = await b.json();
  ok(a.ok && b.ok && ja.refresh_token !== jb.refresh_token, `two refreshes at once both work (${a.status}, ${b.status})`);
  await db.query(`UPDATE auth.refresh_tokens SET revoked_at = now() - interval '30 seconds' WHERE token_hash = encode(sha256($1::bytea), 'hex')`, [rt]);
  await sleep(250);
  const late = await refresh(rt);
  ok((await late.json()).error_code === 'refresh_token_already_used', 'reuse later → treated as theft');
  await sleep(250);
  ok(!(await refresh(ja.refresh_token)).ok, 'the whole session is ended');

  section('Auth · email validation');
  r = await client().auth.signUp({ email: 'victim@gmail.com(x)@evil.com', password: 'Test-password-1' });
  ok(r.error?.code === 'validation_failed', 'comment-style address refused');
  r = await client().auth.signUp({ email: 'a,b@evil.com', password: 'Test-password-1' });
  ok(r.error?.code === 'validation_failed', 'list-style address refused');

  // A request with a fake secret in the URL: run.sh checks afterwards that the
  // gateway log has the request but never the secret.
  await fetch(`${env.url}/auth/v1/verify?token=HSETESTSECRET123456789&type=signup`, { redirect: 'manual' });

  section('Auth · redirect allow-list');
  const H = { apikey: env.service, authorization: `Bearer ${env.service}`, 'content-type': 'application/json' };
  const before = (await (await fetch(`${env.url}/auth/v1/admin/settings`, { headers: H })).json()).general;
  const putGeneral = (general) => fetch(`${env.url}/auth/v1/admin/settings/general`, { method: 'PUT', headers: H, body: JSON.stringify(general) });
  try {
    const r0 = await putGeneral({ ...before, redirect_urls: [...(before.redirect_urls ?? []), 'https://shop.hse-test.example/**', 'hsetest.app://login-callback'] });
    ok(r0.status === 200, 'allow-list saved');
    await sleep(5200); // auth keeps settings for 5 s
    const go = async (to) => (await fetch(`${env.url}/auth/v1/verify?type=signup&token=hse-test-bad&redirect_to=${encodeURIComponent(to)}`, { redirect: 'manual' })).status;
    ok((await go('https://shop.hse-test.example/auth/callback')) === 303, '"site/**" allows pages on that site');
    ok((await go('https://shop.hse-test.example')) === 303, '…and the site itself');
    ok((await go('hsetest.app://login-callback')) === 303, 'an app link listed exactly is allowed');
    ok((await go('https://shop.hse-test.example.evil.com/x')) === 400, 'a look-alike domain is refused (site.evil.com)');
    ok((await go('https://shop.hse-test.examplex/x')) === 400, 'a longer domain is refused');
    ok((await go('https://user@shop.hse-test.example.evil.com/')) === 400, 'tricks with user@ are refused');
    ok((await go('hsetest.app://other')) === 400, 'an app link not listed is refused');

    section('Auth · Google sign-in is tied to the browser that started it');
    const g = before.google ?? {};
    if (g.enabled || g.client_secret_set) ok(true, 'skipped: this instance has real Google settings');
    else {
      const putGoogle = (v) => fetch(`${env.url}/auth/v1/admin/settings/google`, { method: 'PUT', headers: H, body: JSON.stringify(v) });
      try {
        await putGoogle({ enabled: true, client_ids: ['hse-test.apps.googleusercontent.com'], client_secret: 'hse-test-secret' });
        await sleep(5200);
        const to = 'https://shop.hse-test.example/auth/callback';
        const a = await fetch(`${env.url}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(to)}`, { redirect: 'manual' });
        const state = new URL(a.headers.get('location') ?? 'http://x').searchParams.get('state');
        const cookie = /hse-oauth-[\w-]+=([^;]+)/.exec(a.headers.get('set-cookie') ?? '')?.[1];
        const name = /(hse-oauth-[\w-]+)=/.exec(a.headers.get('set-cookie') ?? '')?.[1];
        ok(a.status === 302 && state && cookie && /HttpOnly/i.test(a.headers.get('set-cookie')), 'sign-in start sets a short HttpOnly cookie');
        const back = (c) =>
          fetch(`${env.url}/auth/v1/callback?state=${encodeURIComponent(state)}&error=access_denied`, { redirect: 'manual', headers: c ? { cookie: `${name}=${c}${more}` } : {} });
        // a second tab starts its own sign-in meanwhile: the browser now sends both cookies
        const tab2 = await fetch(`${env.url}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(to)}`, { redirect: 'manual' });
        const cookie2 = /(hse-oauth-[\w-]+=[^;]+)/.exec(tab2.headers.get('set-cookie') ?? '')?.[1];
        const more = `; ${cookie2}`;
        ok(cookie2 && !cookie2.startsWith(`${name}=`), 'a second tab gets its own cookie');
        let b = await back(null);
        ok(b.status === 400 && (await b.json()).error_code === 'bad_oauth_state', 'coming back without the cookie (someone else’s link) is refused');
        b = await back('x'.repeat(cookie.length));
        ok(b.status === 400, 'a wrong cookie is refused');
        b = await back(cookie);
        ok(b.status === 303 && (b.headers.get('location') ?? '').startsWith(to), 'the first tab still comes back to the app');
      } finally {
        await putGoogle({ enabled: false, client_ids: g.client_ids ?? [], client_secret: null });
      }
    }
  } finally {
    await putGeneral(before);
  }
}

