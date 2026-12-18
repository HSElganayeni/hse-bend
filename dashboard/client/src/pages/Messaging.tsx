import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { IconCopy } from '../ui/icons';
import { api } from '../api';
import { Badge, CopyField, ErrorBox, Field, Modal } from '../ui/kit';
import { confirm, toast } from '../ui/feedback';
import { BackLink } from '../ui/back';

interface Overview {
  running: boolean;
  push: {
    apns: { keyId: string; teamId: string; bundleId: string; sandbox: boolean; hasKey: boolean };
    fcm: { projectId: string; clientEmail: string; hasServiceAccount: boolean };
    minimal: { on: boolean; title: string; body: string };
  };
  whatsapp: { phoneNumberId: string; apiVersion: string; hasToken: boolean; hasAppSecret: boolean; verifyToken: string | null };
  devices: { platform: string; active: number; total: number }[];
  last24h: { channel: string; status: string; n: number }[];
}
interface Msg {
  id: string;
  channel: string;
  source: string;
  status: string;
  recipients: number;
  sent: number;
  delivered: number;
  read: number;
  summary: string | null;
  first_address: string | null;
  created_at: string;
}
interface Delivery {
  id: string;
  address: string;
  platform: string | null;
  status: string;
  attempts: number;
  error: string | null;
  provider_id: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  next_attempt_at: string;
  user_email: string | null;
}
interface Device {
  id: string;
  platform: string;
  token: string;
  app_version: string | null;
  last_seen_at: string;
  disabled_at: string | null;
  last_error: string | null;
  user_email: string | null;
}

type Tab = 'push' | 'whatsapp' | 'email' | 'log';
const tone = (s: string) => (s === 'sent' ? 'ok' : s === 'failed' ? 'bad' : s === 'partial' ? 'warn' : 'muted') as 'ok' | 'bad' | 'warn' | 'muted';
const when = (t: string | null) => (t ? new Date(t).toLocaleString() : '—');

function readFile(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    if (f.size > 64 * 1024) return reject(new Error('File is too big for a key file'));
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error('Could not read the file'));
    r.readAsText(f);
  });
}

function Code({ snippets }: { snippets: Record<string, string> }) {
  const names = Object.keys(snippets);
  const [cur, setCur] = useState(names[0]!);
  return (
    <>
      <div className="panel-head">
        <div className="tabs" role="tablist" style={{ marginBottom: 0 }}>
          {names.map((n) => (
            <button key={n} role="tab" aria-selected={cur === n} className={cur === n ? 'active' : ''} onClick={() => setCur(n)}>
              {n}
            </button>
          ))}
        </div>
        <button
          className="btn ghost small"
          style={{ marginLeft: 'auto' }}
          onClick={() => navigator.clipboard.writeText(snippets[cur]!).then(() => toast('Copied.'))}
        >
          <IconCopy size={14} /> Copy
        </button>
      </div>
      <pre className="code-output">{snippets[cur]}</pre>
    </>
  );
}

function Saved({ on, children }: { on: boolean; children: ReactNode }) {
  return on ? <Badge tone="ok">{children}</Badge> : <Badge tone="muted">Not set up</Badge>;
}

// ---------------------------------------------------------------- push
function PushTab({ o, reload, setError }: { o: Overview; reload: () => void; setError: (e: string | null) => void }) {
  const a = o.push.apns;
  const [apns, setApns] = useState({ keyId: a.keyId, teamId: a.teamId, bundleId: a.bundleId, sandbox: a.sandbox, p8: '' });
  const [sa, setSa] = useState('');
  const [minimal, setMinimal] = useState(o.push.minimal);
  const [devices, setDevices] = useState<Device[]>([]);
  const [test, setTest] = useState({ email: '', title: 'Test notification', body: 'Sent from your dashboard.' });

  const loadDevices = useCallback(() => {
    api
      .get<{ devices: Device[] }>('/api/messaging/devices')
      .then((d) => setDevices(d.devices))
      .catch(() => {});
  }, []);
  useEffect(loadDevices, [loadDevices]);

  const save = async (body: unknown, done: string) => {
    try {
      await api.put('/api/messaging/push', body);
      toast(done);
      setError(null);
      reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <h3>iPhone and iPad (Apple)</h3>
          <Saved on={a.hasKey}>Key saved</Saved>
        </div>
        <p className="muted small">
          From your Apple developer account: Keys → create a key with "Apple Push Notifications service", download the .p8 file
          once.
        </p>
        <div className="form-grid">
          <Field label="Key ID">
            <input value={apns.keyId} onChange={(e) => setApns({ ...apns, keyId: e.target.value.trim().toUpperCase() })} placeholder="ABC123DEFG" />
          </Field>
          <Field label="Team ID">
            <input value={apns.teamId} onChange={(e) => setApns({ ...apns, teamId: e.target.value.trim().toUpperCase() })} placeholder="TEAM123456" />
          </Field>
          <Field label="Bundle ID (your app)">
            <input value={apns.bundleId} onChange={(e) => setApns({ ...apns, bundleId: e.target.value.trim() })} placeholder="com.company.app" />
          </Field>
          <Field label={a.hasKey ? '.p8 key file (only to replace it)' : '.p8 key file'}>
            <input
              type="file"
              accept=".p8"
              onChange={async (e) => {
                const f = e.target.files?.[0];
                if (f) setApns({ ...apns, p8: await readFile(f).catch((err) => (setError(err.message), '')) });
              }}
            />
          </Field>
        </div>
        <label className="check">
          <input type="checkbox" checked={apns.sandbox} onChange={(e) => setApns({ ...apns, sandbox: e.target.checked })} />
          Development builds (Xcode / TestFlight sandbox). Leave off for App Store apps.
        </label>
        <div className="row-actions">
          <button className="btn primary small" onClick={() => void save({ apns }, 'Apple push settings saved.')}>
            Save
          </button>
          {a.hasKey && (
            <button
              className="btn danger ghost small"
              onClick={async () => {
                if (await confirm('Remove the Apple key?', { detail: 'iPhones stop receiving notifications.', confirmLabel: 'Remove' }))
                  void save({ apns: { clear: true } }, 'Apple key removed.');
              }}
            >
              Remove
            </button>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3>Android (Firebase)</h3>
          <Saved on={o.push.fcm.hasServiceAccount}>{o.push.fcm.projectId}</Saved>
        </div>
        <p className="muted small">
          Firebase console → Project settings → Service accounts → "Generate new private key". Upload that JSON file here.
        </p>
        {o.push.fcm.hasServiceAccount && <p className="small">Signed in as {o.push.fcm.clientEmail}</p>}
        <Field label={o.push.fcm.hasServiceAccount ? 'Service-account file (only to replace it)' : 'Service-account file'}>
          <input
            type="file"
            accept=".json,application/json"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) setSa(await readFile(f).catch((err) => (setError(err.message), '')));
            }}
          />
        </Field>
        <div className="row-actions">
          <button className="btn primary small" disabled={!sa} onClick={() => void save({ fcm: { serviceAccount: sa } }, 'Firebase file saved.')}>
            Save
          </button>
          {o.push.fcm.hasServiceAccount && (
            <button
              className="btn danger ghost small"
              onClick={async () => {
                if (await confirm('Remove the Firebase file?', { detail: 'Android phones stop receiving notifications.', confirmLabel: 'Remove' }))
                  void save({ fcm: { clear: true } }, 'Firebase file removed.');
              }}
            >
              Remove
            </button>
          )}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3>Private notifications</h3>
          <label className="switch" style={{ marginLeft: 'auto' }}>
            <input
              type="checkbox"
              checked={minimal.on}
              onChange={(e) => {
                const next = { ...minimal, on: e.currentTarget.checked };
                setMinimal(next);
                void save({ minimal: next }, next.on ? 'Private notifications on.' : 'Private notifications off.');
              }}
            />
            <span className="switch-track" aria-hidden="true" />
            {minimal.on ? 'On' : 'Off'}
          </label>
        </div>
        <p className="muted small">
          When on, Apple and Google only carry the short text below. The app gets the real text from your server with the
          message id (<code>hse_message_id</code>).
        </p>
        <div className="form-grid">
          <Field label="Title shown">
            <input value={minimal.title} maxLength={100} onChange={(e) => setMinimal({ ...minimal, title: e.target.value })} />
          </Field>
          <Field label="Text shown">
            <input value={minimal.body} maxLength={200} onChange={(e) => setMinimal({ ...minimal, body: e.target.value })} />
          </Field>
        </div>
        <div className="row-actions">
          <button className="btn small" onClick={() => void save({ minimal }, 'Saved.')}>
            Save text
          </button>
        </div>
      </section>

      <section className="panel">
        <h3>Send a test</h3>
        <div className="form-grid">
          <Field label="User's email">
            <input value={test.email} onChange={(e) => setTest({ ...test, email: e.target.value })} placeholder="someone@example.com" />
          </Field>
          <Field label="Title">
            <input value={test.title} onChange={(e) => setTest({ ...test, title: e.target.value })} />
          </Field>
        </div>
        <Field label="Text">
          <input value={test.body} onChange={(e) => setTest({ ...test, body: e.target.value })} />
        </Field>
        <div className="row-actions">
          <button
            className="btn small"
            onClick={async () => {
              try {
                await api.post('/api/messaging/test', { channel: 'push', ...test });
                toast('Queued. See it in Log.');
                setError(null);
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Send test
          </button>
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3>Devices</h3>
          <span className="muted small">
            {o.devices.map((d) => `${d.active} ${d.platform === 'ios' ? 'Apple' : 'Android'}`).join(' · ') || 'none yet'}
          </span>
        </div>
        {devices.length === 0 ? (
          <p className="muted">No phones yet. Apps add themselves after sign-in (see the code below).</p>
        ) : (
          <div className="grid-wrap" style={{ maxHeight: 320 }}>
            <table className="grid">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Phone</th>
                  <th>Last seen</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {devices.map((d) => (
                  <tr key={d.id}>
                    <td>{d.user_email ?? '—'}</td>
                    <td>
                      {d.platform === 'ios' ? 'Apple' : 'Android'} <span className="muted mono small">{d.token}</span>
                    </td>
                    <td>{when(d.last_seen_at)}</td>
                    <td>{d.disabled_at ? <Badge tone="bad">Stopped: {d.last_error ?? 'token no longer valid'}</Badge> : <Badge tone="ok">Active</Badge>}</td>
                    <td>
                      <button
                        className="btn ghost small"
                        onClick={async () => {
                          await api.del(`/api/messaging/devices/${d.id}`);
                          loadDevices();
                          reload();
                        }}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <h3>Connect your app</h3>
        <p className="muted small">After the user signs in, the app sends its push token once (and again when it changes).</p>
        <Code
          snippets={{
            Swift: `// after sign-in, with the APNs device token (Data → hex string)
let token = deviceToken.map { String(format: "%02x", $0) }.joined()
var req = URLRequest(url: URL(string: "\\(SUPABASE_URL)/messaging/v1/devices")!)
req.httpMethod = "POST"
req.setValue("Bearer \\(session.accessToken)", forHTTPHeaderField: "Authorization")
req.setValue(SUPABASE_ANON_KEY, forHTTPHeaderField: "apikey")
req.setValue("application/json", forHTTPHeaderField: "Content-Type")
req.httpBody = try JSONEncoder().encode(["token": token, "platform": "ios"])
_ = try await URLSession.shared.data(for: req)`,
            Kotlin: `// after sign-in, with the FCM token
val token = FirebaseMessaging.getInstance().token.await()
httpClient.post("$SUPABASE_URL/messaging/v1/devices") {
    header("Authorization", "Bearer \${supabase.auth.currentAccessTokenOrNull()}")
    header("apikey", SUPABASE_ANON_KEY)
    contentType(ContentType.Application.Json)
    setBody("""{"token":"$token","platform":"android"}""")
}`,
            'Send from a function': `// in an HSE function (server code: uses the service key)
await fetch(\`\${Deno.env.get('SUPABASE_URL')}/messaging/v1/push\`, {
  method: 'POST',
  headers: {
    Authorization: \`Bearer \${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}\`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    user_ids: [order.user_id],
    title: 'Order shipped',
    body: 'Your order is on its way.',
    data: { order_id: order.id },
  }),
})`,
            'Send from SQL': `-- in a job or a trigger (runs as service_role)
SELECT messaging.send_push(
  ARRAY['<user id>']::uuid[], 'Order shipped', 'Your order is on its way.',
  '{"order_id": 42}'::jsonb
);`,
          }}
        />
      </section>
    </>
  );
}

// ---------------------------------------------------------------- whatsapp
function WhatsappTab({ o, reload, setError }: { o: Overview; reload: () => void; setError: (e: string | null) => void }) {
  const w = o.whatsapp;
  const [f, setF] = useState({ phoneNumberId: w.phoneNumberId, apiVersion: w.apiVersion, token: '', appSecret: '' });
  const [apiUrl, setApiUrl] = useState('');
  useEffect(() => {
    api
      .get<{ apiUrl: string }>('/api/settings')
      .then((x) => setApiUrl(x.apiUrl))
      .catch(() => {});
  }, []);
  const [test, setTest] = useState({ to: '', template: 'hello_world', language: 'en_US', params: '' });
  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <h3>WhatsApp Business (Meta)</h3>
          <Saved on={w.hasToken && !!w.phoneNumberId}>Connected</Saved>
        </div>
        <p className="muted small">
          From Meta for Developers → your app → WhatsApp → API Setup. Use a permanent "system user" access token for live apps.
          Messages to customers must use templates Meta has approved, unless the customer wrote to you in the last 24 hours.
        </p>
        <div className="form-grid">
          <Field label="Phone number ID">
            <input value={f.phoneNumberId} onChange={(e) => setF({ ...f, phoneNumberId: e.target.value.trim() })} placeholder="106540352242922" />
          </Field>
          <Field label="API version">
            <input value={f.apiVersion} onChange={(e) => setF({ ...f, apiVersion: e.target.value.trim() })} />
          </Field>
        </div>
        <Field label={w.hasToken ? 'Access token (only to replace it)' : 'Access token'}>
          <input type="password" autoComplete="off" value={f.token} onChange={(e) => setF({ ...f, token: e.target.value.trim() })} />
        </Field>
        <Field
          label={w.hasAppSecret ? 'App secret (only to replace it)' : 'App secret (for delivery status)'}
          hint="Meta app → App settings → Basic → App secret. Lets this server check that status updates really come from Meta."
        >
          <input type="password" autoComplete="off" value={f.appSecret} onChange={(e) => setF({ ...f, appSecret: e.target.value.trim() })} />
        </Field>
        <div className="row-actions">
          <button
            className="btn primary small"
            onClick={async () => {
              try {
                await api.put('/api/messaging/whatsapp', f);
                toast('WhatsApp settings saved.');
                setF({ ...f, token: '', appSecret: '' });
                setError(null);
                reload();
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Save
          </button>
          {w.hasToken && (
            <button
              className="btn danger ghost small"
              onClick={async () => {
                if (await confirm('Disconnect WhatsApp?', { confirmLabel: 'Remove' })) {
                  await api.put('/api/messaging/whatsapp', { clear: true });
                  reload();
                }
              }}
            >
              Remove
            </button>
          )}
        </div>
      </section>
      {w.verifyToken && (
        <section className="panel">
          <div className="panel-head">
            <h3>Delivery status</h3>
            <Saved on={w.hasAppSecret}>On</Saved>
          </div>
          <p className="muted small">
            See in the log when a message reached the phone and when it was read. In the Meta app → WhatsApp → Configuration →
            Webhook: paste this address and token, then subscribe to <span className="mono">messages</span>. Also save the App secret
            above.
          </p>
          <Field label="Callback URL">
            <CopyField value={`${apiUrl}/messaging/v1/whatsapp/webhook`} />
          </Field>
          <Field label="Verify token">
            <CopyField value={w.verifyToken} />
          </Field>
        </section>
      )}
      <section className="panel">
        <h3>Send a test</h3>
        <div className="form-grid">
          <Field label="To (international format)">
            <input value={test.to} onChange={(e) => setTest({ ...test, to: e.target.value })} placeholder="+966500000000" />
          </Field>
          <Field label="Template">
            <input value={test.template} onChange={(e) => setTest({ ...test, template: e.target.value.trim() })} />
          </Field>
          <Field label="Language">
            <input value={test.language} onChange={(e) => setTest({ ...test, language: e.target.value.trim() })} />
          </Field>
          <Field label="Values for {{1}}, {{2}}… (comma separated)">
            <input value={test.params} onChange={(e) => setTest({ ...test, params: e.target.value })} />
          </Field>
        </div>
        <div className="row-actions">
          <button
            className="btn small"
            onClick={async () => {
              try {
                await api.post('/api/messaging/test', {
                  channel: 'whatsapp',
                  ...test,
                  params: test.params ? test.params.split(',').map((s) => s.trim()) : [],
                });
                toast('Queued. See it in Log.');
                setError(null);
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Send test
          </button>
        </div>
      </section>
      <section className="panel">
        <h3>Send from your code</h3>
        <Code
          snippets={{
            'From a function': `await fetch(\`\${Deno.env.get('SUPABASE_URL')}/messaging/v1/whatsapp\`, {
  method: 'POST',
  headers: {
    Authorization: \`Bearer \${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}\`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    to: '+966500000000',
    template: { name: 'order_shipped', language: 'ar', params: ['Sara', '#1042'] },
  }),
})`,
            'From SQL': `SELECT messaging.send_whatsapp('+966500000000', 'order_shipped', 'ar', ARRAY['Sara', '#1042']);`,
          }}
        />
      </section>
    </>
  );
}

// ---------------------------------------------------------------- email
function EmailTab({ setError }: { setError: (e: string | null) => void }) {
  const [test, setTest] = useState({ to: '', subject: 'Test email', body: 'Sent from your dashboard.' });
  return (
    <>
      <section className="panel">
        <h3>Email</h3>
        <p className="muted small">
          Uses the same mail server as sign-in emails: <a href="#users">Authentication → Emails</a>. Without one, development
          prints emails to the auth log and production refuses to send.
        </p>
        <div className="form-grid">
          <Field label="To">
            <input value={test.to} onChange={(e) => setTest({ ...test, to: e.target.value })} placeholder="someone@example.com" />
          </Field>
          <Field label="Subject">
            <input value={test.subject} onChange={(e) => setTest({ ...test, subject: e.target.value })} />
          </Field>
        </div>
        <Field label="Text">
          <input value={test.body} onChange={(e) => setTest({ ...test, body: e.target.value })} />
        </Field>
        <div className="row-actions">
          <button
            className="btn small"
            onClick={async () => {
              try {
                await api.post('/api/messaging/test', { channel: 'email', ...test });
                toast('Queued. See it in Log.');
                setError(null);
              } catch (e) {
                setError((e as Error).message);
              }
            }}
          >
            Send test
          </button>
        </div>
      </section>
      <section className="panel">
        <h3>Send from your code</h3>
        <Code
          snippets={{
            'From a function': `await fetch(\`\${Deno.env.get('SUPABASE_URL')}/messaging/v1/email\`, {
  method: 'POST',
  headers: {
    Authorization: \`Bearer \${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}\`,
    'Content-Type': 'application/json',
  },
  body: JSON.stringify({
    to: customer.email,
    subject: 'Your receipt',
    html: '<h1>Thank you!</h1><p>…</p>',
  }),
})`,
            'From SQL': `SELECT messaging.send_email('someone@example.com', 'Your receipt', '<h1>Thank you!</h1>');`,
          }}
        />
      </section>
    </>
  );
}

// ---------------------------------------------------------------- log
function LogTab({ setError }: { setError: (e: string | null) => void }) {
  const [list, setList] = useState<Msg[]>([]);
  const [channel, setChannel] = useState('');
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState<{ message: Record<string, any>; deliveries: Delivery[] } | null>(null);

  const load = useCallback(() => {
    const q = new URLSearchParams();
    if (channel) q.set('channel', channel);
    if (status) q.set('status', status);
    api
      .get<{ messages: Msg[] }>(`/api/messaging/messages?${q}`)
      .then((d) => setList(d.messages))
      .catch((e) => setError(e.message));
  }, [channel, status, setError]);
  useEffect(() => {
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [load]);

  const show = async (id: string) => setOpen(await api.get(`/api/messaging/messages/${id}`));

  return (
    <section className="panel">
      <div className="panel-head">
        <h3>Messages</h3>
        <select data-filter value={channel} onChange={(e) => setChannel(e.target.value)} style={{ width: 'auto', marginLeft: 'auto' }}>
          <option value="">All channels</option>
          <option value="push">Push</option>
          <option value="whatsapp">WhatsApp</option>
          <option value="email">Email</option>
        </select>
        <select data-filter value={status} onChange={(e) => setStatus(e.target.value)} style={{ width: 'auto' }}>
          <option value="">Any status</option>
          <option value="queued">Waiting</option>
          <option value="sent">Sent</option>
          <option value="partial">Partly sent</option>
          <option value="failed">Failed</option>
        </select>
      </div>
      {list.length === 0 ? (
        <p className="muted">Nothing sent yet. Kept for 30 days.</p>
      ) : (
        <div className="grid-wrap">
          <table className="grid clickable">
            <thead>
              <tr>
                <th>When</th>
                <th>Channel</th>
                <th>What</th>
                <th>To</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {list.map((m) => (
                <tr key={m.id} onClick={() => void show(m.id)} tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && void show(m.id)}>
                  <td>{when(m.created_at)}</td>
                  <td>{m.channel === 'push' ? 'Push' : m.channel === 'email' ? 'Email' : 'WhatsApp'}</td>
                  <td>{m.summary || '—'}</td>
                  <td>{m.channel === 'push' ? `${m.recipients} phone${m.recipients === 1 ? '' : 's'}` : m.first_address}</td>
                  <td>
                    <Badge tone={tone(m.status)}>
                      {m.status === 'queued' ? 'Waiting' : m.status === 'partial' ? `Partly sent (${m.sent}/${m.recipients})` : m.status === 'sent' ? 'Sent' : 'Failed'}
                    </Badge>
                    {m.channel === 'whatsapp' && m.status !== 'failed' && (m.read > 0 || m.delivered > 0) && (
                      <span className="muted small"> · {m.read > 0 ? 'read' : 'delivered'}</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {open && (
        <Modal title="Message" onClose={() => setOpen(null)} wide>
          <pre className="code-output">{JSON.stringify(open.message.content, null, 2)}</pre>
          <table className="grid" style={{ marginTop: 12 }}>
            <thead>
              <tr>
                <th>To</th>
                <th>Status</th>
                <th>Tries</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {open.deliveries.map((d) => (
                <tr key={d.id}>
                  <td>
                    {d.user_email ?? d.address}
                    {d.platform && <span className="muted small"> · {d.platform === 'ios' ? 'Apple' : 'Android'} {d.address}</span>}
                  </td>
                  <td>
                    <Badge tone={tone(d.status)}>{d.status === 'queued' ? 'Waiting' : d.status}</Badge>
                  </td>
                  <td>{d.attempts}</td>
                  <td className="small">
                    {d.error ??
                      [d.sent_at && `Sent ${when(d.sent_at)}`, d.delivered_at && `delivered ${when(d.delivered_at)}`, d.read_at && `read ${when(d.read_at)}`]
                        .filter(Boolean)
                        .join(' · ')}
                    {d.status === 'queued' && d.attempts > 0 && <span className="muted"> · next try {when(d.next_attempt_at)}</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {open.deliveries.some((d) => d.status === 'failed') && (
            <div className="row-actions">
              <button
                className="btn small"
                onClick={async () => {
                  try {
                    await api.post(`/api/messaging/messages/${open.message.id}/retry`);
                    toast('Sending again.');
                    setOpen(null);
                    load();
                  } catch (e) {
                    setError((e as Error).message);
                  }
                }}
              >
                Retry failed
              </button>
            </div>
          )}
        </Modal>
      )}
    </section>
  );
}

export function Messaging() {
  const [o, setO] = useState<Overview | null>(null);
  const [tab, setTab] = useState<Tab>('push');
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    api
      .get<Overview>('/api/messaging')
      .then(setO)
      .catch((e) => setError(e.message));
  }, []);
  useEffect(reload, [reload]);

  const sent = o?.last24h.filter((x) => x.status === 'sent').reduce((a, x) => a + x.n, 0) ?? 0;
  const failed = o?.last24h.filter((x) => x.status === 'failed' || x.status === 'partial').reduce((a, x) => a + x.n, 0) ?? 0;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <BackLink />
          <h1>Messaging</h1>
          <p className="muted">
            Push notifications, WhatsApp and email from your functions and jobs.
            {o && ` Last 24 h: ${sent} sent${failed ? `, ${failed} with problems` : ''}.`}
          </p>
        </div>
        {o && !o.running && <Badge tone="bad">Messaging service not responding</Badge>}
      </header>
      <ErrorBox error={error} />
      <div className="tabs">
        {(['push', 'whatsapp', 'email', 'log'] as Tab[]).map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {t === 'push' ? 'Push' : t === 'whatsapp' ? 'WhatsApp' : t === 'email' ? 'Email' : 'Log'}
          </button>
        ))}
      </div>
      {o && (
        <div className="settings wide">
          {tab === 'push' && <PushTab o={o} reload={reload} setError={setError} />}
          {tab === 'whatsapp' && <WhatsappTab o={o} reload={reload} setError={setError} />}
          {tab === 'email' && <EmailTab setError={setError} />}
          {tab === 'log' && <LogTab setError={setError} />}
        </div>
      )}
    </div>
  );
}
