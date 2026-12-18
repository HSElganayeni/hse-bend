import { useCallback, useEffect, useState } from 'react';
import { IconCopy } from '../ui/icons';
import { api } from '../api';
import { Badge, Field, Modal } from '../ui/kit';
import { confirm, toast } from '../ui/feedback';

interface AiKey {
  id: string;
  name: string;
  can_write: boolean;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_by: string | null;
}

const copy = (t: string) => navigator.clipboard.writeText(t).then(() => toast('Copied.'));

function Snippet({ label, text }: { label: string; text: string }) {
  return (
    <div className="ai-snippet">
      <div className="panel-head">
        <strong className="small">{label}</strong>
        <button className="btn ghost small" style={{ marginLeft: 'auto' }} onClick={() => void copy(text)}>
          <IconCopy size={14} /> Copy
        </button>
      </div>
      <pre className="code-output">{text}</pre>
    </div>
  );
}

function NewKey({ token, canWrite, onClose }: { token: string; canWrite: boolean; onClose: () => void }) {
  const url = `${window.location.origin}/mcp`;
  return (
    <Modal title="Your AI access key" onClose={onClose} wide>
      <p className="small">
        <strong>Copy it now</strong>: it won't be shown again. Treat it like a password
        {canWrite ? '. This key can change your database and deploy functions.' : ' (this key can only read).'}
      </p>
      <Snippet label="Key" text={token} />
      <Snippet label="AI tools that connect over HTTP (most of them)" text={`URL:     ${url}\nHeader:  Authorization: Bearer ${token}`} />
      <Snippet
        label="AI apps that only take a config file (mcpServers JSON, then restart the app)"
        text={JSON.stringify(
          {
            mcpServers: {
              'hse-bend': {
                command: 'npx',
                args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${AUTH_HEADER}'],
                env: { AUTH_HEADER: `Bearer ${token}` },
              },
            },
          },
          null,
          2,
        )}
      />
      <p className="muted small">
        On the VPS the dashboard is only reachable through your SSH tunnel, so the AI tool must run on the computer with the
        tunnel open. AI apps that run in a web browser would need a public address, which is not offered on purpose.
      </p>
      <div className="row-actions">
        <button className="btn primary small" onClick={onClose}>
          I saved it
        </button>
      </div>
    </Modal>
  );
}

export function AiAccess() {
  const [keys, setKeys] = useState<AiKey[]>([]);
  const [available, setAvailable] = useState(true);
  const [form, setForm] = useState({ name: '', canWrite: false, days: '90' });
  const [created, setCreated] = useState<{ token: string; canWrite: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api
      .get<{ keys: AiKey[]; available: boolean }>('/api/ai-keys')
      .then((d) => {
        setKeys(d.keys);
        setAvailable(d.available);
      })
      .catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const create = async () => {
    setError(null);
    if (
      form.canWrite &&
      !(await confirm('Let this AI change things?', {
        detail:
          'It will be able to run any SQL as the database owner (including deleting data) and deploy functions. Every action is logged. Use a read-only key unless you need this.',
        confirmLabel: 'Confirm',
      }))
    )
      return;
    try {
      const r = await api.post<{ token: string }>('/api/ai-keys', {
        name: form.name,
        canWrite: form.canWrite,
        days: form.days === 'never' ? null : Number(form.days),
      });
      setCreated({ token: r.token, canWrite: form.canWrite });
      setForm({ name: '', canWrite: false, days: '90' });
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const active = keys.filter((k) => !k.revoked_at && (!k.expires_at || new Date(k.expires_at) > new Date()));
  return (
    <section className="panel">
      <h3>AI assistants (MCP)</h3>
      <p className="muted small">
        Let an AI tool (any app that supports MCP) look at this project: tables, access rules, functions, logs, and read-only
        queries. A "can change" key also lets it run SQL and deploy functions. Every action is in the activity log.
      </p>
      {!available && <p className="small" style={{ color: 'var(--warn)' }}>AI queries are off: run sh scripts/update-env.sh and restart.</p>}
      {error && <p className="small" style={{ color: 'var(--bad)' }}>{error}</p>}
      {active.length > 0 && (
        <ul className="rules">
          {active.map((k) => (
            <li key={k.id} className="rule">
              <div className="rule-main">
                <Badge tone={k.can_write ? 'warn' : 'ok'}>{k.can_write ? 'Can change' : 'Read only'}</Badge>
                <span>
                  {k.name}{' '}
                  <span className="muted small">
                    · last used {k.last_used_at ? new Date(k.last_used_at).toLocaleString() : 'never'}
                    {k.expires_at ? ` · expires ${new Date(k.expires_at).toLocaleDateString()}` : ''}
                  </span>
                </span>
                <div className="rule-actions">
                  <button
                    className="btn danger ghost small"
                    onClick={async () => {
                      if (!(await confirm(`Turn off the key "${k.name}"?`, { confirmLabel: 'Turn off' }))) return;
                      await api.del(`/api/ai-keys/${k.id}`);
                      toast('Key turned off.');
                      load();
                    }}
                  >
                    Turn off
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="form-grid">
        <Field label="New key for">
          <input value={form.name} maxLength={60} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="AI tool on my laptop" />
        </Field>
        <Field label="Expires">
          <select value={form.days} onChange={(e) => setForm({ ...form, days: e.target.value })}>
            <option value="7">in 7 days</option>
            <option value="30">in 30 days</option>
            {!form.canWrite && <option value="90">in 90 days</option>}
            {!form.canWrite && <option value="365">in a year</option>}
            {!form.canWrite && <option value="never">never</option>}
          </select>
        </Field>
      </div>
      <label className="check">
        <input type="checkbox" checked={form.canWrite} onChange={(e) =>
            setForm({ ...form, canWrite: e.target.checked, days: e.target.checked && !['7', '30'].includes(form.days) ? '7' : form.days })
          }
        />
        Can change things (run SQL, deploy functions) — such keys expire within 30 days
      </label>
      <div className="row-actions">
        <button className="btn small" disabled={!form.name.trim()} onClick={() => void create()}>
          Make key
        </button>
      </div>
      {created && <NewKey token={created.token} canWrite={created.canWrite} onClose={() => setCreated(null)} />}
    </section>
  );
}
