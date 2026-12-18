import { useCallback, useEffect, useState, type KeyboardEvent } from 'react';
import { api, ApiError } from '../api';
import { Badge, CopyField, Empty, ErrorBox, Field, Modal, Skeleton } from '../ui/kit';
import { IconFunctions, IconPlus } from '../ui/icons';
import { confirm, toast } from '../ui/feedback';
import { ListPane } from '../ui/layout';
import { hashParts } from '../ui/palette';

type Access = 'signed_in' | 'api_key' | 'public';
interface FnRow {
  name: string;
  access: Access;
  active_version: number | null;
  versions: number;
  updated_at: string;
}
interface FnDetail {
  fn: {
    name: string;
    access: Access;
    timeout_s: number;
    memory_mb: number;
    service_key: boolean;
    active_version: number | null;
    draft: string;
  };
  versions: { version: number; created_by: string | null; created_at: string }[];
  secrets: { key: string; updated_at: string }[];
  url: string;
}
interface LogLine {
  t: string;
  kind: 'request' | 'log' | 'system';
  id?: string | null;
  v?: number;
  method?: string;
  path?: string;
  status?: number;
  ms?: number;
  error?: string;
  level?: 'info' | 'error';
  msg?: string;
}

const ACCESS: { id: Access; title: string; text: string }[] = [
  { id: 'signed_in', title: 'Signed-in users only', text: 'Callers must be signed in to your app (their session is checked). Recommended.' },
  { id: 'api_key', title: 'Anyone with your app key', text: 'Any call that includes your anon key — i.e. any visitor of your app, signed in or not.' },
  { id: 'public', title: 'Public (no key) ⚠', text: '⚠ Anyone on the internet can call it. Use only for webhooks (payments, WhatsApp…) and check their signature in your code.' },
];
const ACCESS_LABEL: Record<Access, string> = { signed_in: 'Signed-in', api_key: 'App key', public: 'Public' };

const when = (t: string) => new Date(t).toLocaleString();
const msg = (e: unknown) => (e instanceof ApiError ? e.message : (e as Error).message);

export function Functions() {
  const [list, setList] = useState<FnRow[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  // follow links like #functions/<name> (command palette)
  useEffect(() => {
    const follow = () => {
      const [p, name] = hashParts();
      if (p === 'functions' && name) setSelected(name);
    };
    follow();
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await api.get<{ functions: FnRow[] }>('/api/functions');
      setList(r.functions);
      setSelected((s) => (s && r.functions.some((f) => f.name === s) ? s : (r.functions[0]?.name ?? null)));
    } catch (e) {
      setError(msg(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="split">
      <ListPane id="functions">
        <div className="list-head">
          <span className="list-title">Functions</span>
          <button className="btn primary small" onClick={() => setCreating(true)}>
            <IconPlus size={14} /> New
          </button>
        </div>
        {list.map((f) => (
          <button key={f.name} className={`list-item ${selected === f.name ? 'active' : ''}`} onClick={() => setSelected(f.name)}>
            <span>{f.name}</span>
            {f.active_version ? <Badge tone="ok">v{f.active_version}</Badge> : <Badge tone="muted">draft</Badge>}
          </button>
        ))}
        {list.length === 0 && !error && <p className="muted small pad">No functions yet.</p>}
      </ListPane>
      <div className="detail-pane">
        <ErrorBox error={error} />
        {selected ? (
          <FunctionView key={selected} name={selected} onChanged={load} />
        ) : (
          <Empty
            icon={<IconFunctions size={26} />}
            title="Functions"
            action={
              <button className="btn primary" onClick={() => setCreating(true)}>
                <IconPlus size={14} /> New function
              </button>
            }
          >
            <p className="muted">
              Server-side code your apps call at <code>/functions/v1/&lt;name&gt;</code> — payments, emails, webhooks… Written in TypeScript, works like
              Supabase Edge Functions.
            </p>
          </Empty>
        )}
      </div>
      {creating && (
        <CreateFunction
          onClose={() => setCreating(false)}
          onCreated={async (n) => {
            setCreating(false);
            await load();
            setSelected(n);
          }}
        />
      )}
    </div>
  );
}

function CreateFunction({ onClose, onCreated }: { onClose: () => void; onCreated: (name: string) => void }) {
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/functions', { name: name.trim(), access: 'signed_in' });
      onCreated(name.trim());
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="New function" onClose={onClose}>
      <Field label="Name" hint="Lowercase letters, digits, - and _. It becomes the URL: /functions/v1/<name>">
        <input autoFocus value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="send-order-email" />
      </Field>
      <ErrorBox error={error} />
      <div className="modal-actions">
        <button className="btn primary" disabled={busy || !name.trim()} onClick={submit}>
          Create
        </button>
        <span className="muted small">You can change who may call it later.</span>
      </div>
    </Modal>
  );
}

type Tab = 'code' | 'test' | 'logs' | 'versions' | 'settings';

function FunctionView({ name, onChanged }: { name: string; onChanged: () => void }) {
  const [d, setD] = useState<FnDetail | null>(null);
  const [tab, setTab] = useState<Tab>('code');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setD(await api.get<FnDetail>(`/api/functions/${name}`));
    } catch (e) {
      setError(msg(e));
    }
  }, [name]);
  useEffect(() => {
    load();
  }, [load]);

  const reload = async () => {
    await load();
    onChanged();
  };

  if (!d) return <div className="page">{error ? <ErrorBox error={error} /> : <Skeleton lines={5} />}</div>;
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <h2>{name}</h2>
          <p className="muted small">
            {d.fn.active_version ? <Badge tone="ok">Live · v{d.fn.active_version}</Badge> : <Badge tone="muted">Not deployed</Badge>}{' '}
            <Badge tone={d.fn.access === 'public' ? 'warn' : 'muted'}>{ACCESS_LABEL[d.fn.access]}</Badge>{' '}
            · {d.fn.timeout_s}s · {d.fn.memory_mb} MB
          </p>
        </div>
        <div style={{ minWidth: 'min(380px, 100%)' }}>
          <CopyField value={d.url} />
        </div>
      </header>
      <div className="tabs">
        {(['code', 'test', 'logs', 'versions', 'settings'] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {{ code: 'Code', test: 'Test', logs: 'Logs', versions: `Versions (${d.versions.length})`, settings: 'Settings & secrets' }[t]}
          </button>
        ))}
      </div>
      {tab === 'code' && <CodeTab d={d} onDeployed={reload} />}
      {tab === 'test' && <TestTab name={name} deployed={!!d.fn.active_version} />}
      {tab === 'logs' && <LogsTab name={name} />}
      {tab === 'versions' && <VersionsTab d={d} onChanged={reload} />}
      {tab === 'settings' && <SettingsTab d={d} onChanged={reload} />}
    </div>
  );
}

function CodeTab({ d, onDeployed }: { d: FnDetail; onDeployed: () => void }) {
  const [source, setSource] = useState(d.fn.draft);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dirty = source !== d.fn.draft;

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const t = e.currentTarget;
      const s = t.selectionStart;
      setSource(source.slice(0, s) + '  ' + source.slice(t.selectionEnd));
      requestAnimationFrame(() => t.setSelectionRange(s + 2, s + 2));
    }
    if ((e.metaKey || e.ctrlKey) && e.key === 's') {
      e.preventDefault();
      void save();
    }
  };
  const save = async () => {
    setError(null);
    await api.put(`/api/functions/${d.fn.name}/draft`, { source });
    toast('Draft saved (not live yet).');
  };
  const deploy = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ version: number }>(`/api/functions/${d.fn.name}/deploy`, { source });
      toast(`Deployed version ${r.version}. It is live now.`);
      onDeployed();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div>
      <div className="toolbar">
        <button className="btn primary" disabled={busy} onClick={deploy}>
          {busy ? 'Checking…' : 'Deploy'}
        </button>
        <button className="btn" disabled={!dirty} onClick={save}>
          Save draft
        </button>
        {dirty && <span className="muted small">Unsaved changes</span>}
        <span className="spacer" />
        <span className="muted small">TypeScript or JavaScript · Node built-ins + @supabase/supabase-js</span>
      </div>
      {error && <pre className="error-box code-error">{error}</pre>}
      <textarea className="code-input" spellCheck={false} value={source} onChange={(e) => setSource(e.target.value)} onKeyDown={onKey} />
    </div>
  );
}

function TestTab({ name, deployed }: { name: string; deployed: boolean }) {
  const [method, setMethod] = useState('POST');
  const [path, setPath] = useState('');
  const [as, setAs] = useState('service');
  const [body, setBody] = useState('{ "name": "Sara" }');
  const [res, setRes] = useState<{ status: number; ms: number; body: string; headers: Record<string, string> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    setError(null);
    try {
      setRes(await api.post(`/api/functions/${name}/test`, { method, path, as, body }));
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  let pretty = res?.body ?? '';
  try {
    pretty = JSON.stringify(JSON.parse(pretty), null, 2);
  } catch {
    /* not JSON */
  }
  return (
    <div>
      {!deployed && <p className="muted">Deploy the function first.</p>}
      <div className="form-grid">
        <Field label="Method">
          <select value={method} onChange={(e) => setMethod(e.target.value)}>
            {['POST', 'GET', 'PUT', 'PATCH', 'DELETE'].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
        </Field>
        <Field label="Call as" hint="Service key passes every access setting.">
          <select value={as} onChange={(e) => setAs(e.target.value)}>
            <option value="service">Service key (admin)</option>
            <option value="anon">App key (anon, not signed in)</option>
            <option value="none">No key</option>
          </select>
        </Field>
      </div>
      <Field label="Extra path (optional)" hint={`/functions/v1/${name}/…`}>
        <input value={path} onChange={(e) => setPath(e.target.value)} placeholder="e.g. orders/42?x=1" />
      </Field>
      {method !== 'GET' && method !== 'DELETE' && (
        <Field label="Body">
          <textarea className="code-input small-code" spellCheck={false} value={body} onChange={(e) => setBody(e.target.value)} />
        </Field>
      )}
      <button className="btn primary" disabled={busy || !deployed} onClick={send}>
        {busy ? 'Running…' : 'Send'}
      </button>
      <ErrorBox error={error} />
      {res && (
        <div className="result" style={{ marginTop: 16 }}>
          <div>
            <Badge tone={res.status < 400 ? 'ok' : 'bad'}>{res.status}</Badge> <span className="muted small">{res.ms} ms</span>
          </div>
          <pre className="code-output">{pretty || '(empty)'}</pre>
        </div>
      )}
    </div>
  );
}

function LogsTab({ name }: { name: string }) {
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setLogs((await api.get<{ logs: LogLine[] }>(`/api/functions/${name}/logs?limit=300`)).logs);
    } catch (e) {
      setError(msg(e));
    }
  }, [name]);
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);
  return (
    <div>
      <div className="toolbar">
        <button className="btn small" onClick={load}>
          Refresh
        </button>
        <span className="muted small">Newest first · refreshes every 5 seconds · console.log / console.error appear here</span>
      </div>
      <ErrorBox error={error} />
      {logs.length === 0 ? (
        <p className="muted">No calls yet.</p>
      ) : (
        <div className="fn-logs">
          {logs.map((l, i) =>
            l.kind === 'request' ? (
              <div key={i} className="fn-log request">
                <span className="muted">{when(l.t)}</span>
                <Badge tone={(l.status ?? 500) < 400 ? 'ok' : (l.status ?? 500) < 500 ? 'warn' : 'bad'}>{l.status}</Badge>
                <span>
                  {l.method} {l.path}
                </span>
                <span className="muted">
                  {l.ms} ms · v{l.v}
                  {l.error ? ` · ${l.error}` : ''}
                </span>
              </div>
            ) : (
              <div key={i} className={`fn-log ${l.level === 'error' ? 'text-bad' : ''}`}>
                <span className="muted">{when(l.t)}</span>
                <pre>{l.msg}</pre>
              </div>
            ),
          )}
        </div>
      )}
    </div>
  );
}

function VersionsTab({ d, onChanged }: { d: FnDetail; onChanged: () => void }) {
  const [view, setView] = useState<{ version: number; source: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const activate = async (v: number) => {
    if (!(await confirm(`Make version ${v} live? Calls will use it right away.`))) return;
    try {
      await api.post(`/api/functions/${d.fn.name}/activate`, { version: v });
      onChanged();
    } catch (e) {
      setError(msg(e));
    }
  };
  const open = async (v: number) => setView(await api.get(`/api/functions/${d.fn.name}/versions/${v}`));
  return (
    <div>
      <ErrorBox error={error} />
      {d.versions.length === 0 ? (
        <p className="muted">Nothing deployed yet. Every deploy is kept here so you can go back.</p>
      ) : (
        <table className="grid">
          <thead>
            <tr>
              <th>Version</th>
              <th>Deployed</th>
              <th>By</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {d.versions.map((v) => (
              <tr key={v.version}>
                <td>
                  v{v.version} {v.version === d.fn.active_version && <Badge tone="ok">Live</Badge>}
                </td>
                <td>{when(v.created_at)}</td>
                <td className="muted">{v.created_by ?? ''}</td>
                <td className="right nowrap">
                  <button className="btn small" onClick={() => open(v.version)}>
                    View code
                  </button>{' '}
                  {v.version !== d.fn.active_version && (
                    <button className="btn small" onClick={() => activate(v.version)}>
                      Make live
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {view && (
        <Modal title={`Version ${view.version}`} onClose={() => setView(null)} wide>
          <pre className="code-output">{view.source}</pre>
        </Modal>
      )}
    </div>
  );
}

function SettingsTab({ d, onChanged }: { d: FnDetail; onChanged: () => void }) {
  const [access, setAccess] = useState<Access>(d.fn.access);
  const [timeout, setTimeoutS] = useState(d.fn.timeout_s);
  const [memory, setMemory] = useState(d.fn.memory_mb);
  const [serviceKey, setServiceKey] = useState(d.fn.service_key);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState<string | null>(null);
  const run = async (f: () => Promise<unknown>, done: string) => {
    setError(null);
    try {
      await f();
      toast(done);
      onChanged();
    } catch (e) {
      setError(msg(e));
    }
  };
  return (
    <div className="settings">
      <ErrorBox error={error} />
      <div className="panel">
        <h3>Who can call it</h3>
        <div className="access-options one-col">
          {ACCESS.map((a) => (
            <label key={a.id} className={`access-option ${access === a.id ? 'active' : ''}`}>
              <input type="radio" checked={access === a.id} onChange={() => setAccess(a.id)} />
              <div>
                <strong>{a.title}</strong>
                <div className="muted small">{a.text}</div>
              </div>
            </label>
          ))}
        </div>
        <div className="form-grid">
          <Field label="Time limit (seconds)" hint="1–300. Longer calls are stopped.">
            <input type="number" min={1} max={300} value={timeout} onChange={(e) => setTimeoutS(Number(e.target.value))} />
          </Field>
          <Field label="Memory (MB)" hint="32–1024">
            <input type="number" min={32} max={1024} value={memory} onChange={(e) => setMemory(Number(e.target.value))} />
          </Field>
        </div>
        <label className="check">
          <input type="checkbox" checked={serviceKey} onChange={(e) => setServiceKey(e.target.checked)} />
          Give it the service key (<code>SUPABASE_SERVICE_ROLE_KEY</code>) — full access, bypasses access rules
        </label>
        <div>
          <button
            className="btn primary"
            onClick={() =>
              run(
                () => api.put(`/api/functions/${d.fn.name}/settings`, { access, timeout_s: timeout, memory_mb: memory, service_key: serviceKey }),
                'Settings saved.',
              )
            }
          >
            Save settings
          </button>
        </div>
      </div>

      <div className="panel">
        <h3>Secrets</h3>
        <p className="muted small">
          Read them in code with <code>Deno.env.get('NAME')</code>. Values are stored encrypted and never shown again.
        </p>
        {d.secrets.map((s) => (
          <div key={s.key} className="policy">
            <code>{s.key}</code>
            <span className="muted small">updated {when(s.updated_at)}</span>
            <button
              className="btn small danger"
              onClick={async () =>
                (await confirm(`Delete secret ${s.key}?`)) &&
                run(() => api.del(`/api/functions/${d.fn.name}/secrets/${s.key}`), `Secret ${s.key} deleted.`)
              }
            >
              Delete
            </button>
          </div>
        ))}
        <div className="add-rule">
          <input placeholder="NAME" value={key} onChange={(e) => setKey(e.target.value.toUpperCase())} />
          <input placeholder="value" type="password" autoComplete="new-password" value={value} onChange={(e) => setValue(e.target.value)} />
          <button
            className="btn"
            disabled={!key || !value}
            onClick={() =>
              run(async () => {
                await api.put(`/api/functions/${d.fn.name}/secrets`, { key, value });
                setKey('');
                setValue('');
              }, 'Secret saved.')
            }
          >
            Save secret
          </button>
        </div>
      </div>

      <div className="panel danger-panel">
        <h3>Danger zone</h3>
        <div className="toolbar">
          {d.fn.active_version && (
            <button
              className="btn danger"
              onClick={async () => (await confirm('Take the function offline? Its code and versions are kept.')) && run(() => api.post(`/api/functions/${d.fn.name}/undeploy`), 'Function is offline.')}
            >
              Take offline
            </button>
          )}
          <button
            className="btn danger"
            onClick={async () =>
              (await confirm(`Delete ${d.fn.name} with all its versions and secrets?`, { typeToConfirm: d.fn.name })) &&
              run(() => api.del(`/api/functions/${d.fn.name}`), 'Function deleted.')
            }
          >
            Delete function
          </button>
        </div>
      </div>
    </div>
  );
}
