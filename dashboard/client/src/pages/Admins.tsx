// Settings → Admins: who can open this dashboard. Invite with a one-time link (no email is sent: pass the
// link on yourself), make a link to set a new password, turn off a lost 2-step, remove. Each change asks
// for your own password. Your own account (password, 2-step) is on the Account page.
import { useEffect, useState } from 'react';
import { api, enc } from '../api';
import { Badge, CopyField, ErrorBox, Field, Modal, Skeleton } from '../ui/kit';
import { toast } from '../ui/feedback';

interface AdminRow {
  id: string;
  email: string;
  created_at: string;
  last_login_at: string | null;
  two_step: boolean;
  you: boolean;
}
interface LinkRow {
  id: string;
  kind: 'invite' | 'reset';
  email: string;
  created_at: string;
  expires_at: string;
  created_by: string | null;
}
/** A change waiting for your password. */
interface Pending {
  title: string;
  text: string;
  label: string;
  danger?: boolean;
  invite?: boolean; // asks for the new admin's email too
  run: (password: string, email: string) => Promise<{ token?: string } | void>;
}

const when = (t: string | null) => (t ? new Date(t).toLocaleString() : 'never');
const linkUrl = (token: string) => `${location.origin}${location.pathname}#join/${token}`;

export function Admins() {
  const [data, setData] = useState<{ admins: AdminRow[]; links: LinkRow[]; linkHours: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [password, setPassword] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<{ url: string; text: string } | null>(null); // a link to pass on

  const load = () =>
    api
      .get<{ admins: AdminRow[]; links: LinkRow[]; linkHours: number }>('/api/admins')
      .then(setData)
      .catch((e: Error) => setError(e.message));
  useEffect(() => void load(), []);

  const hours = data?.linkHours ?? 72;
  const ask = (p: Pending) => {
    setPassword('');
    setEmail('');
    setError(null);
    setPending(p);
  };
  async function go() {
    if (!pending) return;
    setBusy(true);
    setError(null);
    try {
      const r = await pending.run(password, email);
      const p = pending;
      setPending(null);
      if (r && r.token)
        setMade({
          url: linkUrl(r.token),
          text: p.invite
            ? `Send this link to ${email.trim()}. It works once, for ${hours} hours.`
            : `Send this link to the admin. It works once, for ${hours} hours, and signs out their old sessions.`,
        });
      else toast('Done.');
      void load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <h3>Admins</h3>
          <button
            className="btn primary small"
            onClick={() =>
              ask({
                title: 'Invite an admin',
                text: `You get a link to send them (no email is sent). It works once, for ${hours} hours. Admins can do everything in this dashboard.`,
                label: 'Make the link',
                invite: true,
                run: (password, email) => api.post('/api/admins/invite', { email, password }),
              })
            }
          >
            Invite an admin
          </button>
        </div>
        {!pending && <ErrorBox error={error} />}
        {!data ? (
          <Skeleton lines={3} />
        ) : (
          <table className="grid">
            <thead>
              <tr>
                <th>Email</th>
                <th>2-step</th>
                <th>Last sign-in</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.admins.map((a) => (
                <tr key={a.id}>
                  <td>
                    {a.email} {a.you && <Badge tone="muted">you</Badge>}
                  </td>
                  <td>{a.two_step ? <Badge tone="ok">on</Badge> : <Badge tone="warn">off</Badge>}</td>
                  <td className="muted small">{when(a.last_login_at)}</td>
                  <td className="row-actions end">
                    {a.you ? (
                      <a className="btn ghost small" href="#account">
                        Your account
                      </a>
                    ) : (
                      <>
                        <button
                          className="btn ghost small"
                          onClick={() =>
                            ask({
                              title: `New password for ${a.email}`,
                              text: `You get a link to send them. With it they set a new password (once, for ${hours} hours); their old sessions end.`,
                              label: 'Make the link',
                              run: (password) => api.post(`/api/admins/${enc(a.id)}/reset-link`, { password }),
                            })
                          }
                        >
                          Password link
                        </button>
                        {a.two_step && (
                          <button
                            className="btn ghost small"
                            onClick={() =>
                              ask({
                                title: `Turn off 2-step for ${a.email}`,
                                text: 'For a lost phone. They sign in with the password only, and should turn 2-step on again on their Account page.',
                                label: 'Turn off',
                                danger: true,
                                run: (password) => api.post(`/api/admins/${enc(a.id)}/2step-off`, { password }),
                              })
                            }
                          >
                            Turn off 2-step
                          </button>
                        )}
                        <button
                          className="btn ghost small danger-text"
                          onClick={() =>
                            ask({
                              title: `Remove ${a.email}`,
                              text: 'They can no longer open this dashboard. Their sessions end now, and links and AI assistant keys they made stop working.',
                              label: 'Remove',
                              danger: true,
                              run: (password) => api.post(`/api/admins/${enc(a.id)}/remove`, { password }),
                            })
                          }
                        >
                          Remove
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {data && data.links.length > 0 && (
        <section className="panel">
          <div className="panel-head">
            <h3>Open links</h3>
          </div>
          <table className="grid">
            <tbody>
              {data.links.map((l) => (
                <tr key={l.id}>
                  <td>
                    {l.kind === 'invite' ? 'Invite' : 'New password'} · {l.email}
                  </td>
                  <td className="muted small">ends {when(l.expires_at)}</td>
                  <td className="row-actions end">
                    <button
                      className="btn ghost small"
                      onClick={() =>
                        api
                          .post(`/api/admins/links/${enc(l.id)}/cancel`, {})
                          .then(() => load())
                          .catch((e: Error) => setError(e.message))
                      }
                    >
                      Cancel link
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">A link can't be shown again. Lost it? Make a new one: the old one stops working.</p>
        </section>
      )}

      <p className="muted small">
        Nobody can sign in at all? On the server run <code>sh scripts/reset-admin.sh</code>.
      </p>

      {pending && (
        <Modal title={pending.title} onClose={() => setPending(null)}>
          <p className="small">{pending.text}</p>
          <ErrorBox error={error} />
          {pending.invite && (
            <Field label="Their email">
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="off" autoFocus />
            </Field>
          )}
          <Field label="Your password">
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              autoFocus={!pending.invite}
              onKeyDown={(e) => e.key === 'Enter' && void go()}
            />
          </Field>
          <div className="row-actions">
            <button className={`btn small ${pending.danger ? 'danger' : 'primary'}`} disabled={busy || !password} onClick={() => void go()}>
              {busy ? 'Please wait…' : pending.label}
            </button>
            <button className="btn ghost small" onClick={() => setPending(null)}>
              Cancel
            </button>
          </div>
        </Modal>
      )}

      {made && (
        <Modal title="The link" onClose={() => setMade(null)}>
          <p className="small">{made.text}</p>
          <CopyField value={made.url} />
          <p className="muted small">It is shown only now. Send it privately (not in a public chat).</p>
          <div className="row-actions">
            <button className="btn primary small" onClick={() => setMade(null)}>
              Done
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
