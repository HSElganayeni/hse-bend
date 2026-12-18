import { copyrightLine } from '../ui/brand';
import { useState, type FormEvent } from 'react';
import { api } from '../api';
import { Brand, ErrorBox, Field } from '../ui/kit';
import { inApp, openServers } from '../app-shell';

export function Login({
  needsSetup,
  projectName,
  onDone,
}: {
  needsSetup: boolean;
  projectName?: string;
  onDone: () => void;
}) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ticket, setTicket] = useState<string | null>(null); // password right, waiting for the app code
  const [otp, setOtp] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (ticket) {
        const r = await api.post<{ usedRecoveryCode?: boolean }>('/api/login/2step', { ticket, code: otp });
        if (r.usedRecoveryCode) sessionStorage.setItem('hse:recovery-used', '1');
        onDone();
        return;
      }
      if (needsSetup) await api.post('/api/setup', { code, email, password });
      else {
        const r = await api.post<{ twoStep?: boolean; ticket?: string }>('/api/login', { email, password });
        if (r.twoStep && r.ticket) {
          setTicket(r.ticket);
          setPassword('');
          return;
        }
      }
      onDone();
    } catch (err) {
      const m = (err as Error).message;
      if (ticket && /expired|password again/.test(m)) {
        setTicket(null);
        setOtp('');
      }
      setError(m);
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (ticket)
    return (
      <div className="auth-page">
        <form className="auth-card" onSubmit={submit}>
          <Brand name={projectName} big />
          <h2>2-step verification</h2>
          <p className="muted small">Enter the 6-digit code from your authenticator app, or one of your recovery codes.</p>
          <ErrorBox error={error} />
          <Field label="Code">
            <input
              value={otp}
              onChange={(e) => setOtp(e.target.value)}
              autoComplete="one-time-code"
              inputMode="text"
              autoFocus
              required
              maxLength={20}
            />
          </Field>
          <button className="btn primary full" disabled={busy}>
            {busy ? 'Please wait…' : 'Verify'}
          </button>
          <button
            type="button"
            className="btn ghost full"
            onClick={() => {
              setTicket(null);
              setOtp('');
              setError(null);
            }}
          >
            Back
          </button>
        </form>
        <p className="auth-foot">{copyrightLine()}</p>
      </div>
    );

  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={submit}>
        <Brand name={projectName} big />
        <h2>{needsSetup ? 'Create your admin account' : 'Sign in to your dashboard'}</h2>
        {needsSetup && (
          <p className="muted small">
            Find the setup code with: <code>docker compose logs dashboard | grep "SETUP CODE"</code>
          </p>
        )}
        <ErrorBox error={error} />
        {needsSetup && (
          <Field label="Setup code">
            <input value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" required />
          </Field>
        )}
        <Field label="Email">
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
        </Field>
        <Field label="Password" hint={needsSetup ? 'At least 12 characters' : undefined}>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={needsSetup ? 'new-password' : 'current-password'}
            minLength={needsSetup ? 12 : undefined}
            required
          />
        </Field>
        <button className="btn primary full" disabled={busy}>
          {busy ? 'Please wait…' : needsSetup ? 'Create account' : 'Sign in'}
        </button>
        {inApp() && (
          <button type="button" className="btn ghost full" onClick={openServers}>
            Other servers
          </button>
        )}
      </form>
      <p className="auth-foot">{copyrightLine()}</p>
    </div>
  );
}
