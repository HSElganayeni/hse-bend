import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { Badge, ErrorBox, Field, Modal } from '../ui/kit';
import { confirm, promptText, toast } from '../ui/feedback';
import { BackLink } from '../ui/back';

interface AccountData {
  email: string;
  twoStep: boolean;
  twoStepSince: string | null;
  recoveryCodesLeft: number;
  sessions: { created_at: string; ip: string | null; user_agent: string | null; current: boolean }[];
}

function Codes({ codes, onClose }: { codes: string[]; onClose: () => void }) {
  const text = codes.join('\n');
  return (
    <Modal title="Your recovery codes" onClose={onClose}>
      <p className="small">
        Each code signs you in once if you lose your phone. <strong>Save them now</strong> (password manager or printed). They
        won't be shown again.
      </p>
      <pre className="code-output recovery-codes">{text}</pre>
      <div className="row-actions">
        <button className="btn small" onClick={() => navigator.clipboard.writeText(text).then(() => toast('Copied.'))}>
          Copy
        </button>
        <button
          className="btn small"
          onClick={() => {
            const a = document.createElement('a');
            a.href = URL.createObjectURL(new Blob([`Dashboard recovery codes\n\n${text}\n`], { type: 'text/plain' }));
            a.download = 'dashboard-recovery-codes.txt';
            a.click();
            URL.revokeObjectURL(a.href);
          }}
        >
          Download
        </button>
        <button className="btn primary small" onClick={onClose}>
          I saved them
        </button>
      </div>
    </Modal>
  );
}

export function Account() {
  const [d, setD] = useState<AccountData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [off, setOff] = useState<{ password: string; code: string } | null>(null);
  const [pw, setPw] = useState({ current: '', password: '', again: '' });
  const [del, setDel] = useState<string | null>(null);

  const load = useCallback(() => {
    api
      .get<AccountData>('/api/account')
      .then(setD)
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    load();
    if (sessionStorage.getItem('hse:recovery-used')) {
      sessionStorage.removeItem('hse:recovery-used');
      setError('You signed in with a recovery code. If you lost your phone, set up 2-step again and get new codes.');
    }
  }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <BackLink />
          <h1>Your account</h1>
          <p className="muted">{d?.email}</p>
        </div>
      </header>
      <ErrorBox error={error} />
      {d && (
        <div className="settings">
          <section className="panel">
            <div className="panel-head">
              <h3>2-step sign-in</h3>
              {d.twoStep ? <Badge tone="ok">On</Badge> : <Badge tone="warn">Off</Badge>}
            </div>
            {!d.twoStep && !setup && (
              <>
                <p className="muted small">
                  After your password, the dashboard also asks for a code from an authenticator app on your phone (Google
                  Authenticator, Microsoft Authenticator, 1Password…). Someone who learns your password still can't get in.
                </p>
                <div className="row-actions">
                  <button className="btn primary small" onClick={() => run(async () => setSetup(await api.post('/api/account/2step/setup')))}>
                    Set up
                  </button>
                </div>
              </>
            )}
            {!d.twoStep && setup && (
              <div className="twostep-setup">
                {/* SVG made by the server from our own data (no outside content) */}
                <div className="qr" dangerouslySetInnerHTML={{ __html: setup.qr }} aria-label="QR code for your authenticator app" />
                <div>
                  <p className="small">1. Scan the code with your authenticator app.</p>
                  <p className="muted small">
                    Can't scan? Enter this key: <code className="mono">{setup.secret.replace(/(.{4})/g, '$1 ').trim()}</code>
                  </p>
                  <p className="small">2. Type the 6-digit code it shows.</p>
                  <Field label="Code">
                    <input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={6} />
                  </Field>
                  <div className="row-actions">
                    <button
                      className="btn primary small"
                      onClick={() =>
                        run(async () => {
                          const r = await api.post<{ recoveryCodes: string[] }>('/api/account/2step/enable', { code });
                          setSetup(null);
                          setCode('');
                          setCodes(r.recoveryCodes);
                          toast('2-step sign-in is on. Other browsers were signed out.');
                          load();
                        })
                      }
                    >
                      Turn on
                    </button>
                    <button className="btn ghost small" onClick={() => setSetup(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            )}
            {d.twoStep && (
              <>
                <p className="muted small">
                  On since {new Date(d.twoStepSince!).toLocaleDateString()}. Recovery codes left: {d.recoveryCodesLeft}.
                </p>
                <div className="row-actions">
                  <button
                    className="btn small"
                    onClick={() =>
                      run(async () => {
                        const appCode = await askCode('New recovery codes', 'Enter a code from your authenticator app.');
                        if (!appCode) return;
                        const r = await api.post<{ recoveryCodes: string[] }>('/api/account/2step/recovery-codes', { code: appCode });
                        setCodes(r.recoveryCodes);
                        load();
                      })
                    }
                  >
                    New recovery codes
                  </button>
                  <button className="btn danger ghost small" onClick={() => setOff({ password: '', code: '' })}>
                    Turn off
                  </button>
                </div>
              </>
            )}
          </section>

          <section className="panel">
            <h3>Password</h3>
            <div className="form-grid">
              <Field label="Current password">
                <input type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
              </Field>
              <div />
              <Field label="New password" hint="At least 12 characters">
                <input type="password" autoComplete="new-password" value={pw.password} onChange={(e) => setPw({ ...pw, password: e.target.value })} />
              </Field>
              <Field label="New password again">
                <input type="password" autoComplete="new-password" value={pw.again} onChange={(e) => setPw({ ...pw, again: e.target.value })} />
              </Field>
            </div>
            <div className="row-actions">
              <button
                className="btn small"
                onClick={() =>
                  run(async () => {
                    if (pw.password !== pw.again) throw new Error('The two new passwords are different');
                    await api.post('/api/account/password', { current: pw.current, password: pw.password });
                    setPw({ current: '', password: '', again: '' });
                    toast('Password changed. Other browsers were signed out.');
                    load();
                  })
                }
              >
                Change password
              </button>
            </div>
          </section>

          <section className="panel">
            <div className="panel-head">
              <h3>Signed-in browsers</h3>
              {d.sessions.length > 1 && (
                <button
                  className="btn ghost small"
                  style={{ marginLeft: 'auto' }}
                  onClick={() =>
                    run(async () => {
                      if (!(await confirm('Sign out every other browser?', { confirmLabel: 'Sign out' }))) return;
                      await api.post('/api/account/sessions/end-others');
                      toast('Other browsers signed out.');
                      load();
                    })
                  }
                >
                  Sign out the others
                </button>
              )}
            </div>
            <ul className="rules">
              {d.sessions.map((s, i) => (
                <li key={i} className="rule">
                  <div className="rule-main">
                    <span>
                      {s.current && <Badge tone="ok">This browser</Badge>} {(s.user_agent ?? 'Unknown browser').slice(0, 90)}
                    </span>
                    <span className="muted small" style={{ marginLeft: 'auto' }}>
                      {s.ip ?? ''} · {new Date(s.created_at).toLocaleString()}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </section>

          <section className="panel danger-panel">
            <h3>Delete your account</h3>
            <p className="muted small">
              Removes your admin account from this dashboard. Your projects and their data stay; the other admins keep running
              them. Links and AI assistant keys you made stop working.
            </p>
            <div className="row-actions">
              <button className="btn danger ghost small" onClick={() => {
                setError(null);
                setDel('');
              }}>
                Delete my account
              </button>
            </div>
          </section>
        </div>
      )}
      {del !== null && (
        <Modal title="Delete your account" onClose={() => setDel(null)}>
          <p className="small">This can't be undone. To come back, another admin has to invite you again.</p>
          <ErrorBox error={error} />
          <Field label="Password">
            <input type="password" autoComplete="current-password" value={del} onChange={(e) => setDel(e.target.value)} />
          </Field>
          <div className="row-actions">
            <button
              className="btn danger small"
              onClick={() =>
                run(async () => {
                  await api.post('/api/account/delete', { password: del });
                  window.location.assign('/');
                })
              }
            >
              Delete my account
            </button>
            <button className="btn ghost small" onClick={() => setDel(null)}>
              Cancel
            </button>
          </div>
        </Modal>
      )}

      {codes && <Codes codes={codes} onClose={() => setCodes(null)} />}
      {off && (
        <Modal title="Turn off 2-step sign-in" onClose={() => setOff(null)}>
          <p className="small">Your dashboard will be protected by the password only.</p>
          <Field label="Password">
            <input type="password" autoComplete="current-password" value={off.password} onChange={(e) => setOff({ ...off, password: e.target.value })} />
          </Field>
          <Field label="Code from your app (or a recovery code)">
            <input value={off.code} onChange={(e) => setOff({ ...off, code: e.target.value })} autoComplete="one-time-code" />
          </Field>
          <div className="row-actions">
            <button
              className="btn danger small"
              onClick={() =>
                run(async () => {
                  await api.post('/api/account/2step/disable', off);
                  setOff(null);
                  toast('2-step sign-in is off.');
                  load();
                })
              }
            >
              Turn off
            </button>
            <button className="btn ghost small" onClick={() => setOff(null)}>
              Cancel
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// Small helper: ask for a code with the in-app prompt dialog.
function askCode(title: string, hint: string): Promise<string | null> {
  return promptText(`${title}: ${hint}`, { placeholder: '123456', confirmLabel: 'Continue' });
}
