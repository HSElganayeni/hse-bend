import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { Badge, Empty, ErrorBox, Field, Modal, Skeleton } from '../ui/kit';
import { IconChevronRight, IconPlus, IconUsers } from '../ui/icons';
import { confirm, toast } from '../ui/feedback';
import { Emails, SignInMethods } from './AuthSettings';
import { BackLink } from '../ui/back';
import { usePhone } from '../ui/layout';

interface User {
  id: string;
  email: string;
  email_confirmed_at: string | null;
  last_sign_in_at: string | null;
  banned_until: string | null;
  created_at: string;
  user_metadata: Record<string, unknown>;
  providers?: string[];
  mfa_enabled?: boolean;
}
interface AuditEvent {
  id: number;
  action: string;
  user_id: string | null;
  ip: string | null;
  details: Record<string, unknown>;
  created_at: string;
}

const fmt = (d: string | null) => (d ? new Date(d).toLocaleString() : '—');

export function Users() {
  const [tab, setTab] = useState<'users' | 'methods' | 'emails' | 'audit'>('users');
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <BackLink />
          <h1>Authentication</h1>
          <p className="muted">Your app's users and security events.</p>
        </div>
      </header>
      <div className="tabs">
        <button className={tab === 'users' ? 'active' : ''} onClick={() => setTab('users')}>
          Users
        </button>
        <button className={tab === 'methods' ? 'active' : ''} onClick={() => setTab('methods')}>
          Sign-in methods
        </button>
        <button className={tab === 'emails' ? 'active' : ''} onClick={() => setTab('emails')}>
          Emails
        </button>
        <button className={tab === 'audit' ? 'active' : ''} onClick={() => setTab('audit')}>
          Security log
        </button>
      </div>
      {tab === 'users' && <UserList />}
      {tab === 'methods' && <SignInMethods />}
      {tab === 'emails' && <Emails />}
      {tab === 'audit' && <Audit />}
    </div>
  );
}

function UserList() {
  const [users, setUsers] = useState<User[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [adding, setAdding] = useState(false);
  const phone = usePhone();
  const [openId, setOpenId] = useState<string | null>(null);
  const [newPassword, setNewPassword] = useState<{ id: string; email: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await api.get<{ users: User[]; total: number }>(`/api/users?page=${page}`);
      setUsers(d.users);
      setTotal(d.total);
      setLoaded(true);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [page]);

  useEffect(() => {
    load();
  }, [load]);

  async function act(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const banned = (u: User) => !!u.banned_until && new Date(u.banned_until) > new Date();
  const pages = Math.max(1, Math.ceil(total / 50));

  const status = (u: User) => (
    <>
      {banned(u) ? (
        <Badge tone="bad">Banned</Badge>
      ) : u.email_confirmed_at ? (
        <Badge tone="ok">Confirmed</Badge>
      ) : (
        <Badge tone="warn">Waiting for email</Badge>
      )}
    </>
  );
  const methods = (u: User) => (
    <>
      {(u.providers?.length ? u.providers : ['email']).join(', ')}
      {u.mfa_enabled && (
        <>
          {' '}
          <Badge tone="ok">2-step</Badge>
        </>
      )}
    </>
  );
  const actions = (u: User) => (
    <>
      {!u.email_confirmed_at && (
        <button className="btn ghost small" onClick={() => act(() => api.put(`/api/users/${u.id}`, { email_confirm: true }))}>
          Confirm
        </button>
      )}
      {u.mfa_enabled && (
        <button
          className="btn ghost small"
          onClick={async () =>
            (await confirm(`Turn off 2-step verification for ${u.email}? (e.g. they lost access to their email)`)) &&
            act(() => api.del(`/api/users/${u.id}/factors`))
          }
        >
          Reset 2-step
        </button>
      )}
      <button className="btn ghost small" onClick={() => setNewPassword(u)}>
        New password
      </button>
      <button
        className="btn ghost small"
        onClick={() => act(() => api.put(`/api/users/${u.id}`, { ban_duration: banned(u) ? 'none' : '876000h' }))}
      >
        {banned(u) ? 'Unban' : 'Ban'}
      </button>
      <button
        className="btn ghost small danger"
        onClick={async () =>
          (await confirm(`Delete ${u.email}? Their sessions end immediately.`)) &&
          act(() => api.del(`/api/users/${u.id}`))
        }
      >
        Delete
      </button>
    </>
  );
  const shown = users.find((u) => u.id === openId); // phones: the user whose details are open

  return (
    <>
      <div className="toolbar">
        <button className="btn primary small" onClick={() => setAdding(true)}>
          <IconPlus size={14} /> Add user
        </button>
        <span className="muted small">{total} user(s)</span>
        <span className="spacer" />
        <button className="btn small" disabled={page <= 1} onClick={() => setPage(page - 1)}>
          ‹
        </button>
        <span className="muted small">
          Page {page} / {pages}
        </span>
        <button className="btn small" disabled={page >= pages} onClick={() => setPage(page + 1)}>
          ›
        </button>
      </div>
      <ErrorBox error={error} />
      {phone && (
        <ul className="row-list boxed">
          {users.map((u) => (
            <li key={u.id}>
              <button className="row-open" onClick={() => setOpenId(u.id)}>
                <span className="row-sum">
                  <b dir="auto">{u.email || u.id}</b>
                  <span className="muted small">Last sign-in: {fmt(u.last_sign_in_at)}</span>
                </span>
                {status(u)}
                <IconChevronRight size={16} className="muted" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {phone && shown && (
        <Modal title={shown.email || 'User'} onClose={() => setOpenId(null)}>
          <ErrorBox error={error} />
          <div className="kv">
            <span>Status</span>
            <span>{status(shown)}</span>
            <span>Sign-in</span>
            <span>{methods(shown)}</span>
            <span>Created</span>
            <span>{fmt(shown.created_at)}</span>
            <span>Last sign-in</span>
            <span>{fmt(shown.last_sign_in_at)}</span>
            <span>ID</span>
            <code>{shown.id}</code>
          </div>
          <div className="sheet-actions">{actions(shown)}</div>
        </Modal>
      )}
      {!phone && <table className="grid">
        <thead>
          <tr>
            <th>Email</th>
            <th>Status</th>
            <th>Sign-in</th>
            <th>Created</th>
            <th>Last sign in</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id}>
              <td>
                {u.email}
                <div className="muted small mono">{u.id}</div>
              </td>
              <td>{status(u)}</td>
              <td className="small">{methods(u)}</td>
              <td className="muted small">{fmt(u.created_at)}</td>
              <td className="muted small">{fmt(u.last_sign_in_at)}</td>
              <td className="right nowrap">{actions(u)}</td>
            </tr>
          ))}
        </tbody>
      </table>}
      {!loaded && !error && <Skeleton lines={5} />}
      {loaded && users.length === 0 && (
        <Empty
          icon={<IconUsers size={26} />}
          title="No users yet"
          action={
            <button className="btn primary small" onClick={() => setAdding(true)}>
              <IconPlus size={14} /> Add user
            </button>
          }
        >
          <p className="muted">
            People who sign in to your app show up here. They sign up from the app itself (email, phone, Google, Apple…), or you add
            one by hand to try things.
          </p>
        </Empty>
      )}
      {newPassword && <NewPassword user={newPassword} onClose={() => setNewPassword(null)} />}
      {adding && (
        <AddUser
          onClose={() => setAdding(false)}
          onDone={() => {
            setAdding(false);
            load();
          }}
        />
      )}
    </>
  );
}

function NewPassword({ user, onClose }: { user: { id: string; email: string }; onClose: () => void }) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api.put(`/api/users/${user.id}`, { password });
      toast(`New password saved for ${user.email}.`);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal title={`New password for ${user.email}`} onClose={onClose}>
      <ErrorBox error={error} />
      <Field label="New password" hint="At least 8 characters. They are signed out everywhere and sign in with this one.">
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" autoFocus />
      </Field>
      <p className="muted small">The old password can&apos;t be shown: only a scrambled copy is stored.</p>
      <div className="modal-actions">
        <span className="spacer" />
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" disabled={busy || password.length < 8} onClick={save}>
          Save password
        </button>
      </div>
    </Modal>
  );
}

function AddUser({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmed, setConfirmed] = useState(true);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="Add user" onClose={onClose}>
      <ErrorBox error={error} />
      <Field label="Email">
        <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoFocus />
      </Field>
      <Field label="Password" hint="At least 8 characters">
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
      </Field>
      <label className="check">
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> Mark email as confirmed
      </label>
      <div className="modal-actions">
        <span className="spacer" />
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn primary"
          onClick={async () => {
            try {
              await api.post('/api/users', { email, password, email_confirm: confirmed });
              onDone();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        >
          Create user
        </button>
      </div>
    </Modal>
  );
}

function Audit() {
  const [events, setEvents] = useState<AuditEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .get<{ events: AuditEvent[] }>('/api/audit')
      .then((d) => setEvents(d.events))
      .catch((e) => setError(e.message));
  }, []);
  const tone = (a: string) =>
    /failed|locked|reuse|banned/.test(a) ? 'bad' : /deleted|updated/.test(a) ? 'warn' : 'muted';
  return (
    <>
      <ErrorBox error={error} />
      <table className="grid">
        <thead>
          <tr>
            <th>Time</th>
            <th>Event</th>
            <th>User</th>
            <th>IP</th>
            <th>Details</th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.id}>
              <td className="muted small nowrap">{fmt(e.created_at)}</td>
              <td>
                <Badge tone={tone(e.action)}>{e.action}</Badge>
              </td>
              <td className="muted small mono">{e.user_id ?? '—'}</td>
              <td className="muted small">{e.ip ?? '—'}</td>
              <td className="muted small mono">{Object.keys(e.details).length ? JSON.stringify(e.details) : ''}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
