import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { Badge, Field, Skeleton } from '../ui/kit';
import { toast } from '../ui/feedback';

interface Settings {
  enabled: boolean;
  emails: string[];
  whatsapp: string[];
  whatsapp_template: string;
  whatsapp_language: string;
  disk_percent: number;
}
interface Problem {
  key: string;
  title: string;
  detail: string | null;
  since: string;
  notified_at: string | null;
}
interface AlertEvent {
  at: string;
  kind: 'problem' | 'reminder' | 'resolved' | 'test';
  title: string;
  sent: string;
}
interface Data {
  settings: Settings;
  problems: Problem[];
  events: AlertEvent[];
  disk: { percent: number; freeGb: number } | null;
}

const KIND: Record<AlertEvent['kind'], { label: string; tone: 'bad' | 'warn' | 'ok' | 'muted' }> = {
  problem: { label: 'Problem', tone: 'bad' },
  reminder: { label: 'Reminder', tone: 'warn' },
  resolved: { label: 'Fixed', tone: 'ok' },
  test: { label: 'Test', tone: 'muted' },
};
const when = (s: string) => new Date(s).toLocaleString();
const lines = (v: string) =>
  v
    .split(/[\n,]/)
    .map((x) => x.trim())
    .filter(Boolean);

export function Alerts() {
  const [data, setData] = useState<Data | null>(null);
  const [form, setForm] = useState({ enabled: false, emails: '', whatsapp: '', template: '', language: 'en', disk: 85 });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    api
      .get<Data>('/api/alerts')
      .then((d) => {
        setData(d);
        const s = d.settings;
        setForm({
          enabled: s.enabled,
          emails: s.emails.join('\n'),
          whatsapp: s.whatsapp.join('\n'),
          template: s.whatsapp_template,
          language: s.whatsapp_language,
          disk: s.disk_percent,
        });
      })
      .catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const save = async () => {
    setError(null);
    try {
      await api.put('/api/alerts', {
        enabled: form.enabled,
        emails: lines(form.emails),
        whatsapp: lines(form.whatsapp),
        whatsapp_template: form.template,
        whatsapp_language: form.language,
        disk_percent: Number(form.disk),
      });
      toast(form.enabled ? 'Alerts are on.' : 'Saved. Alerts are off.');
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const run = async (what: 'test' | 'check') => {
    setBusy(true);
    setError(null);
    try {
      if (what === 'test') {
        const r = await api.post<{ sent: string }>('/api/alerts/test', {});
        toast(`Test sent: ${r.sent}`);
      } else {
        const r = await api.post<{ problems: Problem[] }>('/api/alerts/check', {});
        toast(r.problems.length ? `${r.problems.length} problem(s) found.` : 'All good.');
      }
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <section className="panel">{error ? <p className="text-bad small">{error}</p> : <Skeleton lines={4} />}</section>;
  return (
    <section className="panel">
      <div className="panel-head">
        <h3>Alerts</h3>
        <Badge tone={data.settings.enabled ? 'ok' : 'muted'}>{data.settings.enabled ? 'on' : 'off'}</Badge>
      </div>
      <p className="muted small">
        Get an email or WhatsApp message when a service stops, the disk is filling up, a backup fails or the HTTPS
        certificate is about to expire — and again when it's fixed. Checked every minute. If the whole server goes down
        nothing on it can send, so also use an outside uptime check.
      </p>

      <h4 className="small">Right now</h4>
      {data.problems.length === 0 ? (
        <p className="small">
          <Badge tone="ok">All good</Badge>
          {data.disk && <span className="muted"> · disk {data.disk.percent}% full, {data.disk.freeGb} GB free</span>}
        </p>
      ) : (
        <ul className="rules">
          {data.problems.map((p) => (
            <li key={p.key} className="rule">
              <div className="rule-main">
                <Badge tone="bad">Problem</Badge>
                <span>
                  {p.title}
                  <span className="muted small">
                    {' '}
                    · since {when(p.since)} · {p.notified_at ? 'alert sent' : data.settings.enabled ? 'alert soon' : 'alerts are off'}
                  </span>
                  {p.detail && <div className="muted small">{p.detail}</div>}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}

      <h4 className="small">Who is told</h4>
      {error && <p className="small" style={{ color: 'var(--bad)' }}>{error}</p>}
      <div className="form-grid">
        <Field label="Email addresses" hint="One per line. Sent through your email settings (Authentication).">
          <textarea rows={3} value={form.emails} onChange={(e) => setForm({ ...form, emails: e.target.value })} placeholder="you@example.com" spellCheck={false} />
        </Field>
        <Field label="WhatsApp numbers" hint="One per line, international format. Sent through Messaging → WhatsApp.">
          <textarea rows={3} value={form.whatsapp} onChange={(e) => setForm({ ...form, whatsapp: e.target.value })} placeholder="+966500000000" spellCheck={false} />
        </Field>
      </div>
      {lines(form.whatsapp).length > 0 && (
        <div className="form-grid">
          <Field label="WhatsApp template" hint="Approved in Meta with one value, {{1}}, for the alert text.">
            <input value={form.template} onChange={(e) => setForm({ ...form, template: e.target.value })} placeholder="server_alert" spellCheck={false} />
          </Field>
          <Field label="Template language">
            <input value={form.language} onChange={(e) => setForm({ ...form, language: e.target.value })} placeholder="en" spellCheck={false} />
          </Field>
        </div>
      )}
      <div className="form-grid">
        <Field label="Disk alert at" hint="% full">
          <input type="number" min={50} max={99} value={form.disk} onChange={(e) => setForm({ ...form, disk: Number(e.target.value) })} />
        </Field>
      </div>
      <label className="check">
        <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
        Send alerts
      </label>
      <div className="row-actions">
        <button className="btn ghost small" disabled={busy} onClick={() => void run('check')}>
          Check now
        </button>
        <button className="btn ghost small" disabled={busy || (!data.settings.emails.length && !data.settings.whatsapp.length)} onClick={() => void run('test')}>
          Send test alert
        </button>
        <button className="btn small" onClick={() => void save()}>
          Save
        </button>
      </div>

      {data.events.length > 0 && (
        <>
          <h4 className="small">Sent lately</h4>
          <ul className="rules">
            {data.events.map((e, i) => (
              <li key={i} className="rule">
                <div className="rule-main">
                  <Badge tone={KIND[e.kind].tone}>{KIND[e.kind].label}</Badge>
                  <span>
                    {e.title}
                    <span className="muted small"> · {when(e.at)}</span>
                    <div className="muted small">{e.sent}</div>
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
