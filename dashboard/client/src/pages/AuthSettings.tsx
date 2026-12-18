import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../api';
import { ErrorBox, Field, Skeleton } from '../ui/kit';

interface General {
  site_url: string;
  redirect_urls: string[];
  require_email_confirm: boolean;
  disable_signup: boolean;
  min_password_length: number;
  otp_expiry_minutes: number;
  secure_email_change: boolean;
}
interface Smtp {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass_set: boolean;
  from: string;
  from_name: string;
}
interface Google {
  enabled: boolean;
  client_ids: string[];
  client_secret_set: boolean;
}
interface Apple {
  enabled: boolean;
  services_id: string;
  bundle_ids: string[];
  team_id: string;
  key_id: string;
  private_key_set: boolean;
}
interface Captcha {
  provider: 'off' | 'altcha' | 'turnstile' | 'hcaptcha';
  site_key: string;
  secret_set: boolean;
  altcha_difficulty: number;
}
type TemplateKind = 'confirmation' | 'recovery' | 'magic_link' | 'mfa_code' | 'reauthentication' | 'email_change';
export interface AuthSettingsData {
  general: General;
  smtp: Smtp;
  google: Google;
  apple: Apple;
  templates: Record<TemplateKind, { subject: string; html: string }>;
  captcha: Captcha;
}

function useSettings() {
  const [data, setData] = useState<AuthSettingsData | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.get<AuthSettingsData>('/api/auth-settings').then(setData).catch((e) => setError(e.message));
  }, []);
  return { data, setData, error };
}

function Section(props: { title: string; hint?: ReactNode; children: ReactNode; onSave: () => Promise<void>; badge?: ReactNode }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  return (
    <section className="panel">
      <div className="panel-head">
        <h3>{props.title}</h3>
        {props.badge}
      </div>
      {props.hint && <p className="muted small">{props.hint}</p>}
      {props.children}
      <div className="toolbar">
        <button
          className="btn primary small"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setMsg(null);
            try {
              await props.onSave();
              setMsg({ ok: true, text: 'Saved' });
            } catch (e) {
              setMsg({ ok: false, text: (e as Error).message });
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? 'Saving…' : 'Save'}
        </button>
        {msg && <span className={`small ${msg.ok ? 'text-ok' : 'text-bad'}`}>{msg.text}</span>}
      </div>
    </section>
  );
}

const CAPTCHA_NAMES = { altcha: 'ALTCHA', turnstile: 'Cloudflare Turnstile', hcaptcha: 'hCaptcha' } as const;
const lines = (v: string) => v.split('\n').map((s) => s.trim()).filter(Boolean);
const Toggle = ({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) => (
  <label className="check">
    <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> {label}
  </label>
);

// ======================================================================== sign-in methods
export function SignInMethods() {
  const { data, setData, error } = useSettings();
  const [g, setG] = useState<General | null>(null);
  const [redirects, setRedirects] = useState('');
  const [google, setGoogle] = useState<Google | null>(null);
  const [googleIds, setGoogleIds] = useState('');
  const [googleSecret, setGoogleSecret] = useState('');
  const [apple, setApple] = useState<Apple | null>(null);
  const [appleBundles, setAppleBundles] = useState('');
  const [appleKey, setAppleKey] = useState('');
  const [apiUrl, setApiUrl] = useState('');
  const [cap, setCap] = useState<Captcha | null>(null);
  const [capSecret, setCapSecret] = useState('');

  useEffect(() => {
    if (!data) return;
    setCap(data.captcha);
    setG(data.general);
    setRedirects(data.general.redirect_urls.join('\n'));
    setGoogle(data.google);
    setGoogleIds(data.google.client_ids.join('\n'));
    setApple(data.apple);
    setAppleBundles(data.apple.bundle_ids.join('\n'));
  }, [data]);
  useEffect(() => {
    api.get<{ apiUrl: string }>('/api/settings').then((s) => setApiUrl(s.apiUrl)).catch(() => {});
  }, []);

  const save = async (section: string, body: unknown) => setData(await api.put<AuthSettingsData>(`/api/auth-settings/${section}`, body));

  if (error) return <ErrorBox error={error} />;
  if (!g || !google || !apple || !cap) return <Skeleton lines={5} />;
  const callback = `${apiUrl}/auth/v1/callback`;

  return (
    <div className="settings">
      <Section
        title="Email & password"
        hint="Always on. Users can sign in with a password, a 6-digit email code, or both."
        onSave={() => save('general', { ...g, redirect_urls: lines(redirects) })}
      >
        <Toggle checked={g.require_email_confirm} onChange={(v) => setG({ ...g, require_email_confirm: v })} label="Users must confirm their email before signing in" />
        <Toggle checked={!g.disable_signup} onChange={(v) => setG({ ...g, disable_signup: !v })} label="Allow new sign-ups" />
        <Toggle
          checked={g.secure_email_change !== false}
          onChange={(v) => setG({ ...g, secure_email_change: v })}
          label="Email change needs a yes from both the old and the new address (safer)"
        />
        <div className="form-grid">
          <Field label="Minimum password length">
            <input type="number" min={8} max={128} value={g.min_password_length} onChange={(e) => setG({ ...g, min_password_length: Number(e.target.value) })} />
          </Field>
          <Field label="Email codes expire after (minutes)" hint="Sign-in, reset and 2-step codes. Confirmation links last 24h.">
            <input type="number" min={1} max={1440} value={g.otp_expiry_minutes} onChange={(e) => setG({ ...g, otp_expiry_minutes: Number(e.target.value) })} />
          </Field>
        </div>
        <Field label="Site URL" hint="Your app's main address. Email links and sign-in return here by default.">
          <input value={g.site_url} onChange={(e) => setG({ ...g, site_url: e.target.value })} placeholder="https://app.example.com" />
        </Field>
        <Field
          label="Allowed redirect URLs (one per line)"
          hint="Other places users may be sent back to. End with /** to allow sub-paths. Mobile: e.g. com.example.app://login-callback"
        >
          <textarea rows={3} value={redirects} onChange={(e) => setRedirects(e.target.value)} spellCheck={false} />
        </Field>
      </Section>

      <Section
        title="Spam protection"
        badge={<span className={`badge ${data!.captcha.provider !== 'off' ? 'ok' : 'muted'}`}>{data!.captcha.provider === 'off' ? 'off' : CAPTCHA_NAMES[data!.captcha.provider]}</span>}
        hint="Stops bots from creating fake accounts or flooding sign-in, email codes and password resets. When it's on, your apps must show the check — they get refused without it."
        onSave={() =>
          save('captcha', {
            provider: cap.provider,
            site_key: cap.site_key,
            altcha_difficulty: cap.altcha_difficulty,
            ...(capSecret ? { secret: capSecret } : {}),
          }).then(() => setCapSecret(''))
        }
      >
        <div className="form-grid">
          <Field label="Protection">
            <select value={cap.provider} onChange={(e) => setCap({ ...cap, provider: e.target.value as Captcha['provider'] })}>
              <option value="off">Off</option>
              <option value="altcha">ALTCHA — runs on your server (recommended)</option>
              <option value="turnstile">Cloudflare Turnstile</option>
              <option value="hcaptcha">hCaptcha</option>
            </select>
          </Field>
          {cap.provider === 'altcha' && (
            <Field label="Difficulty" hint="Higher = more work for bots, a little slower on old phones. 50,000 takes well under a second.">
              <input type="number" min={1000} max={1000000} step={1000} value={cap.altcha_difficulty} onChange={(e) => setCap({ ...cap, altcha_difficulty: Number(e.target.value) })} />
            </Field>
          )}
        </div>
        {(cap.provider === 'turnstile' || cap.provider === 'hcaptcha') && (
          <div className="form-grid">
            <Field label="Site key" hint="Public — goes in your app.">
              <input value={cap.site_key} onChange={(e) => setCap({ ...cap, site_key: e.target.value })} spellCheck={false} />
            </Field>
            <Field label="Secret key" hint={cap.secret_set ? 'Saved ✓ — leave empty to keep it' : `From your ${CAPTCHA_NAMES[cap.provider]} account`}>
              <input type="password" value={capSecret} onChange={(e) => setCapSecret(e.target.value)} autoComplete="off" />
            </Field>
          </div>
        )}
        {cap.provider === 'altcha' && (
          <p className="muted small">
            Apps get a puzzle from <code>{apiUrl}/auth/v1/captcha/challenge</code>, solve it with the open-source ALTCHA widget, and pass the result as{' '}
            <code>captchaToken</code> — the same option as with Supabase. Nothing is sent to another company.
          </p>
        )}
        {(cap.provider === 'turnstile' || cap.provider === 'hcaptcha') && (
          <p className="muted small">
            Apps show the {CAPTCHA_NAMES[cap.provider]} widget with the site key and pass its token as <code>captchaToken</code>. The token is checked with {CAPTCHA_NAMES[cap.provider]}.
          </p>
        )}
      </Section>

      <Section
        title="Google"
        badge={<span className={`badge ${google.enabled ? 'ok' : 'muted'}`}>{google.enabled ? 'enabled' : 'off'}</span>}
        hint={
          <>
            In Google Cloud Console → Credentials, create OAuth client IDs. For the web client, add this redirect URI:{' '}
            <code>{callback}</code>
          </>
        }
        onSave={() =>
          save('google', { enabled: google.enabled, client_ids: lines(googleIds), ...(googleSecret ? { client_secret: googleSecret } : {}) }).then(() =>
            setGoogleSecret(''),
          )
        }
      >
        <Toggle checked={google.enabled} onChange={(v) => setGoogle({ ...google, enabled: v })} label="Enable Sign in with Google" />
        <Field label="Client IDs (one per line)" hint="First line = Web client (Next.js). Add the iOS and Android client IDs below it.">
          <textarea rows={3} value={googleIds} onChange={(e) => setGoogleIds(e.target.value)} spellCheck={false} />
        </Field>
        <Field label="Web client secret" hint={google.client_secret_set ? 'Saved ✓ — leave empty to keep it' : 'Required for web sign-in'}>
          <input type="password" value={googleSecret} onChange={(e) => setGoogleSecret(e.target.value)} autoComplete="off" />
        </Field>
      </Section>

      <Section
        title="Apple"
        badge={<span className={`badge ${apple.enabled ? 'ok' : 'muted'}`}>{apple.enabled ? 'enabled' : 'off'}</span>}
        hint={
          <>
            In Apple Developer → Identifiers / Keys. For web sign-in, set the Services ID return URL to <code>{callback}</code>
          </>
        }
        onSave={() =>
          save('apple', {
            enabled: apple.enabled,
            services_id: apple.services_id,
            bundle_ids: lines(appleBundles),
            team_id: apple.team_id,
            key_id: apple.key_id,
            ...(appleKey ? { private_key: appleKey } : {}),
          }).then(() => setAppleKey(''))
        }
      >
        <Toggle checked={apple.enabled} onChange={(v) => setApple({ ...apple, enabled: v })} label="Enable Sign in with Apple" />
        <div className="form-grid">
          <Field label="Services ID (web)" hint="e.g. com.example.web">
            <input value={apple.services_id} onChange={(e) => setApple({ ...apple, services_id: e.target.value })} />
          </Field>
          <Field label="iOS bundle IDs (one per line)" hint="e.g. com.example.app">
            <textarea rows={2} value={appleBundles} onChange={(e) => setAppleBundles(e.target.value)} spellCheck={false} />
          </Field>
          <Field label="Team ID">
            <input value={apple.team_id} onChange={(e) => setApple({ ...apple, team_id: e.target.value })} />
          </Field>
          <Field label="Key ID">
            <input value={apple.key_id} onChange={(e) => setApple({ ...apple, key_id: e.target.value })} />
          </Field>
        </div>
        <Field label="Private key (.p8 file contents)" hint={apple.private_key_set ? 'Saved ✓ — leave empty to keep it' : 'Needed for web sign-in'}>
          <textarea rows={4} value={appleKey} onChange={(e) => setAppleKey(e.target.value)} placeholder="-----BEGIN PRIVATE KEY-----" spellCheck={false} />
        </Field>
      </Section>
    </div>
  );
}

// ======================================================================== emails
const KINDS: { id: TemplateKind; label: string; when: string }[] = [
  { id: 'confirmation', label: 'Confirm sign-up', when: 'After sign-up, to confirm the email address.' },
  { id: 'magic_link', label: 'Sign-in code', when: 'Passwordless sign-in with a 6-digit code (and one-click link).' },
  { id: 'recovery', label: 'Reset password', when: 'When a user forgets their password.' },
  { id: 'mfa_code', label: '2-step verification code', when: 'Second step after password, for users who turned it on.' },
  { id: 'reauthentication', label: 'Confirm password change', when: 'Code to confirm a password change when the last sign-in was over an hour ago.' },
  { id: 'email_change', label: 'Change email', when: 'When a user changes their email: sent to the new address (and the current one, if both must confirm).' },
];
const VARS = ['{{ .Token }}', '{{ .ConfirmationURL }}', '{{ .TokenHash }}', '{{ .SiteURL }}', '{{ .Email }}', '{{ .NewEmail }}', '{{ .RedirectTo }}'];

export function Emails() {
  const { data, setData, error } = useSettings();
  const [smtp, setSmtp] = useState<Smtp | null>(null);
  const [pass, setPass] = useState('');
  const [kind, setKind] = useState<TemplateKind>('confirmation');
  const [tpls, setTpls] = useState<AuthSettingsData['templates'] | null>(null);
  const [testTo, setTestTo] = useState('');
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    if (!data) return;
    setSmtp(data.smtp);
    setTpls(data.templates);
  }, [data]);

  const preview = useMemo(() => {
    const t = tpls?.[kind];
    if (!t) return '';
    const sample: Record<string, string> = {
      Token: '482915',
      ConfirmationURL: 'https://example.com/link',
      TokenHash: 'abc123',
      SiteURL: data?.general.site_url ?? '',
      Email: 'user@example.com',
      RedirectTo: data?.general.site_url ?? '',
    };
    return t.html.replace(/\{\{\s*\.(\w+)\s*\}\}/g, (_m, n: string) => sample[n] ?? '');
  }, [tpls, kind, data]);

  if (error) return <ErrorBox error={error} />;
  if (!smtp || !tpls) return <Skeleton lines={5} />;
  const save = async (section: string, body: unknown) => setData(await api.put<AuthSettingsData>(`/api/auth-settings/${section}`, body));
  const t = tpls[kind];

  return (
    <div className="settings wide">
      <Section
        title="Sending server (SMTP)"
        badge={
          <span className={`badge ${data?.smtp.host ? 'ok' : 'warn'}`}>
            {data?.smtp.host ? 'configured' : 'not set — emails are only printed to the log'}
          </span>
        }
        hint="Use your own mail server (e.g. mail.mayadinco.com) or any SMTP provider. Port 587 + STARTTLS, or 465 + SSL."
        onSave={() => save('smtp', { ...smtp, ...(pass ? { pass } : {}) }).then(() => setPass(''))}
      >
        <div className="form-grid">
          <Field label="Host">
            <input value={smtp.host} onChange={(e) => setSmtp({ ...smtp, host: e.target.value })} placeholder="mail.example.com" />
          </Field>
          <Field label="Port">
            <input type="number" value={smtp.port} onChange={(e) => setSmtp({ ...smtp, port: Number(e.target.value) })} />
          </Field>
          <Field label="Username">
            <input value={smtp.user} onChange={(e) => setSmtp({ ...smtp, user: e.target.value })} autoComplete="off" />
          </Field>
          <Field label="Password" hint={smtp.pass_set ? 'Saved ✓ — leave empty to keep it' : undefined}>
            <input type="password" value={pass} onChange={(e) => setPass(e.target.value)} autoComplete="new-password" />
          </Field>
          <Field label="Sender email">
            <input value={smtp.from} onChange={(e) => setSmtp({ ...smtp, from: e.target.value })} placeholder="no-reply@example.com" />
          </Field>
          <Field label="Sender name">
            <input value={smtp.from_name} onChange={(e) => setSmtp({ ...smtp, from_name: e.target.value })} placeholder="My App" />
          </Field>
        </div>
        <Toggle checked={smtp.secure} onChange={(v) => setSmtp({ ...smtp, secure: v })} label="SSL from the start (port 465). Off = STARTTLS (port 587, still encrypted)" />
      </Section>

      <Section title="Email templates" hint="Edit the subject and HTML. Arabic text is fine." onSave={() => save('templates', tpls)}>
        <div className="tabs">
          {KINDS.map((k) => (
            <button key={k.id} className={kind === k.id ? 'active' : ''} onClick={() => setKind(k.id)}>
              {k.label}
            </button>
          ))}
        </div>
        <p className="muted small">{KINDS.find((k) => k.id === kind)?.when}</p>
        <Field label="Subject">
          <input value={t.subject} onChange={(e) => setTpls({ ...tpls, [kind]: { ...t, subject: e.target.value } })} />
        </Field>
        <div className="template-editor">
          <Field label="HTML">
            <textarea rows={18} value={t.html} onChange={(e) => setTpls({ ...tpls, [kind]: { ...t, html: e.target.value } })} spellCheck={false} />
          </Field>
          <div className="field">
            <span className="field-label">Preview</span>
            <EmailPreview html={preview} />
          </div>
        </div>
        <p className="muted small">
          Variables: {VARS.map((v) => <code key={v} className="var">{v}</code>)}
        </p>
      </Section>

      <section className="panel">
        <h3>Send a test email</h3>
        <p className="muted small">Uses the saved SMTP settings and the saved "{KINDS.find((k) => k.id === kind)?.label}" template.</p>
        <div className="toolbar">
          <input value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="you@example.com" style={{ maxWidth: 320 }} />
          <button
            className="btn small"
            onClick={async () => {
              setTestMsg(null);
              try {
                await api.post('/api/auth-settings/test-email', { to: testTo, template: kind });
                setTestMsg({ ok: true, text: data?.smtp.host ? 'Sent — check the inbox (and spam).' : 'No SMTP saved yet: printed to the auth log.' });
              } catch (e) {
                setTestMsg({ ok: false, text: (e as Error).message });
              }
            }}
          >
            Send test
          </button>
          {testMsg && <span className={`small ${testMsg.ok ? 'text-ok' : 'text-bad'}`}>{testMsg.text}</span>}
        </div>
      </section>
    </div>
  );
}

/** Sandboxed preview: separate page with its own strict policy; can't reach the dashboard or run template scripts. */
function EmailPreview({ html }: { html: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.source === frame.current?.contentWindow && e.data === 'hse-preview-ready') setReady(true);
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, []);
  useEffect(() => {
    if (ready) frame.current?.contentWindow?.postMessage(html, '*');
  }, [html, ready]);
  return <iframe ref={frame} className="email-preview" title="Email preview" sandbox="allow-scripts" src="/email-preview" />;
}
