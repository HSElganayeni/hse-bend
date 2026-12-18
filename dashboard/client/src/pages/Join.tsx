// A one-time link from another admin (#join/<token>): join as a new admin, or set a new password.
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '../api';
import { Brand, ErrorBox, Field } from '../ui/kit';
import { copyrightLine } from '../ui/brand';

export function Join({ token, projectName, onDone }: { token: string; projectName?: string; onDone: () => void }) {
  const [link, setLink] = useState<{ kind: 'invite' | 'reset'; email: string } | null>(null);
  const [password, setPassword] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [signInNow, setSignInNow] = useState(false); // password set, 2-step still needed

  useEffect(() => {
    api
      .post<{ kind: 'invite' | 'reset'; email: string }>('/api/join/check', { token })
      .then(setLink)
      .catch((e: Error) => setError(e.message));
  }, [token]);

  const leave = () => {
    history.replaceState(null, '', '#overview');
    onDone();
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (password !== again) return setError('The two passwords are not the same');
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ signedIn: boolean }>('/api/join', { token, password });
      if (r.signedIn) leave();
      else setSignInNow(true);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-page">
      <form className="auth-card" onSubmit={submit}>
        <Brand name={projectName} big />
        {signInNow ? (
          <>
            <h2>Password changed</h2>
            <p className="muted small">Sign in with your new password and the code from your authenticator app.</p>
            <button type="button" className="btn primary full" onClick={leave}>
              Go to sign in
            </button>
          </>
        ) : (
          <>
            <h2>{link?.kind === 'reset' ? 'Set a new password' : 'Join as an admin'}</h2>
            {link && (
              <p className="muted small">
                {link.kind === 'reset' ? 'For ' : 'You were invited as '}
                <strong>{link.email}</strong>. This link works once.
              </p>
            )}
            <ErrorBox error={error} />
            {link && (
              <>
                <Field label="New password" hint="At least 12 characters">
                  <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" minLength={12} required autoFocus />
                </Field>
                <Field label="Same password again">
                  <input type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" minLength={12} required />
                </Field>
                <button className="btn primary full" disabled={busy}>
                  {busy ? 'Please wait…' : link.kind === 'reset' ? 'Save password' : 'Create my account'}
                </button>
              </>
            )}
            <button type="button" className="btn ghost full" onClick={leave}>
              Back to sign in
            </button>
          </>
        )}
      </form>
      <p className="auth-foot">{copyrightLine()}</p>
    </div>
  );
}
