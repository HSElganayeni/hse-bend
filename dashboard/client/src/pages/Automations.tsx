import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../api';
import { Badge, CopyField, Empty, ErrorBox, Field, Modal, Skeleton } from '../ui/kit';
import { IconCalendar, IconChevronRight, IconClose, IconHook, IconPlay, IconPlus } from '../ui/icons';
import { confirm, toast } from '../ui/feedback';
import { ListPane } from '../ui/layout';
import { hashParts } from '../ui/palette';
import { BackLink } from '../ui/back';

type Action = 'sql' | 'function' | 'url';
interface JobRow {
  id: string;
  name: string;
  schedule: string;
  timezone: string;
  action: Action;
  enabled: boolean;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
}
interface Job extends JobRow {
  sql: string | null;
  function_name: string | null;
  method: string;
  url: string | null;
  headers: Record<string, string>;
  body: string | null;
  timeout_s: number;
}
interface Run {
  id: string;
  trigger: string;
  status: 'running' | 'ok' | 'error' | 'skipped';
  message: string | null;
  started_at: string;
  duration_ms: number | null;
}
interface HookRow {
  id: string;
  name: string;
  table_name: string;
  events: string[];
  target: 'function' | 'url';
  function_name: string | null;
  url: string | null;
  enabled: boolean;
  failed: number;
  pending: number;
}
interface Hook extends HookRow {
  method: string;
  headers: Record<string, string>;
  timeout_s: number;
  secret_hint: string;
}
interface Delivery {
  id: string;
  type: string;
  status: 'pending' | 'delivering' | 'delivered' | 'failed';
  attempts: number;
  last_status_code: number | null;
  last_error: string | null;
  created_at: string;
  next_attempt_at: string;
  payload: string;
}

type Kind = 'jobs' | 'hooks';
type Sel = { kind: 'job' | 'hook'; id: string } | { kind: 'new-job' | 'new-hook' } | null;

const when = (t: string | null) => (t ? new Date(t).toLocaleString() : '—');
const msg = (e: unknown) => (e instanceof ApiError ? e.message : (e as Error).message);
const tone = (s: string | null) => (s === 'ok' || s === 'delivered' ? 'ok' : s === 'error' || s === 'failed' ? 'bad' : s === 'skipped' ? 'warn' : 'muted');

const PRESETS = [
  ['* * * * *', 'Every minute'],
  ['*/5 * * * *', 'Every 5 minutes'],
  ['0 * * * *', 'Every hour'],
  ['0 3 * * *', 'Every day at 03:00'],
  ['0 9 * * 1', 'Every Monday at 09:00'],
  ['0 0 1 * *', 'First day of every month'],
] as const;

export function Automations() {
  const [jobs, setJobs] = useState<JobRow[] | null>(null);
  const [hooks, setHooks] = useState<HookRow[] | null>(null);
  const [meta, setMeta] = useState<{ tables: string[]; functions: string[]; timezones: string[]; schedulerOk: boolean }>({
    tables: [], functions: [], timezones: ['UTC'], schedulerOk: true,
  });
  const [kind, setKind] = useState<Kind>('jobs');
  const [sel, setSel] = useState<Sel>(null);
  useEffect(() => {
    const follow = () => {
      const [p, k, id] = hashParts();
      if (p !== 'automations') return;
      if ((k === 'job' || k === 'hook') && id) {
        setKind(k === 'job' ? 'jobs' : 'hooks');
        setSel({ kind: k, id });
      } else if (k === 'jobs' || k === 'hooks') {
        setKind(k);
        setSel(null);
      }
    };
    follow();
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [newSecret, setNewSecret] = useState<string | null>(null); // shown once after creating a webhook

  const load = useCallback(async () => {
    try {
      const [j, h] = await Promise.all([
        api.get<{ jobs: JobRow[]; timezones: string[]; schedulerOk: boolean }>('/api/jobs'),
        api.get<{ webhooks: HookRow[]; tables: string[]; functions: string[] }>('/api/webhooks'),
      ]);
      setJobs(j.jobs);
      setHooks(h.webhooks);
      setMeta({ tables: h.tables, functions: h.functions, timezones: j.timezones, schedulerOk: j.schedulerOk });
    } catch (e) {
      setError(msg(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const pick = (k: Kind) => {
    setKind(k);
    setSel(null);
    history.replaceState(null, '', `#automations/${k}`);
  };
  const failing = (hooks ?? []).reduce((n, h) => n + (h.failed ? 1 : 0), 0);
  const jobErrors = (jobs ?? []).filter((j) => j.enabled && j.last_status === 'error').length;
  const title = kind === 'jobs' ? 'Scheduled jobs' : 'Webhooks';
  const current = sel && 'id' in sel ? (sel.kind === 'job' ? jobs?.find((j) => j.id === sel.id)?.name : hooks?.find((h) => h.id === sel.id)?.name) : null;

  return (
    <div className="split">
      <ListPane id="automations">
        <div className="list-head">
          <span className="list-title">Jobs & Webhooks</span>
        </div>
        <button className={`list-item ${kind === 'jobs' ? 'active' : ''}`} onClick={() => pick('jobs')}>
          <span className="list-item-name">
            <IconCalendar size={15} className="list-ico" /> Scheduled jobs
          </span>
          {jobErrors ? <Badge tone="bad">{jobErrors} failed</Badge> : <span className="muted small">{jobs?.length ?? ''}</span>}
        </button>
        <button className={`list-item ${kind === 'hooks' ? 'active' : ''}`} onClick={() => pick('hooks')}>
          <span className="list-item-name">
            <IconHook size={15} className="list-ico" /> Webhooks
          </span>
          {failing ? <Badge tone="bad">{failing} failing</Badge> : <span className="muted small">{hooks?.length ?? ''}</span>}
        </button>
        <p className="muted small list-note">
          {kind === 'jobs'
            ? 'Run SQL, a function or a URL on a schedule, e.g. every night at 03:00.'
            : "Send a table's new, changed and deleted rows to a function or a URL."}
        </p>
      </ListPane>
      <div className="detail-pane">
        <div className="page">
          <ErrorBox error={error} />
          {!meta.schedulerOk && (
            <div className="notice bad" style={{ marginBottom: 14 }}>
              The scheduler isn't running, so jobs and webhooks are paused. Check: <code>docker compose logs scheduler</code>
            </div>
          )}
          <BackLink />
          <nav className="crumbs-bar" aria-label="Breadcrumb">
            {sel ? (
              <button className="link-btn" onClick={() => pick(kind)}>
                {title}
              </button>
            ) : (
              <h1>{title}</h1>
            )}
            {sel && (
              <>
                <IconChevronRight size={14} className="muted" />
                <span dir="auto">{sel.kind === 'new-job' ? 'New job' : sel.kind === 'new-hook' ? 'New webhook' : (current ?? '…')}</span>
              </>
            )}
            <span className="spacer" />
            {!sel && (
              <button className="btn primary small" onClick={() => setSel({ kind: kind === 'jobs' ? 'new-job' : 'new-hook' })}>
                <IconPlus size={14} /> {kind === 'jobs' ? 'New job' : 'New webhook'}
              </button>
            )}
          </nav>
          {!sel && kind === 'jobs' && (
            !jobs ? <Skeleton lines={4} /> : jobs.length === 0 ? (
              <Empty icon={<IconCalendar size={26} />} title="No scheduled jobs yet" action={<button className="btn primary small" onClick={() => setSel({ kind: 'new-job' })}><IconPlus size={14} /> New job</button>}>
                <p className="muted">A job runs SQL, one of your functions or a web address on a schedule — for example a clean-up every night.</p>
              </Empty>
            ) : (
              <table className="grid clickable">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>When</th>
                    <th>Does</th>
                    <th>Last run</th>
                    <th>Next run</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((j) => (
                    <tr key={j.id} tabIndex={0} onClick={() => setSel({ kind: 'job', id: j.id })} onKeyDown={(e) => e.key === 'Enter' && setSel({ kind: 'job', id: j.id })}>
                      <td dir="auto">
                        <b>{j.name}</b> {!j.enabled && <Badge tone="muted">off</Badge>}
                      </td>
                      <td>
                        <code>{j.schedule}</code> <span className="muted small">{j.timezone}</span>
                      </td>
                      <td className="muted">{j.action === 'sql' ? 'SQL' : j.action === 'function' ? 'Function' : 'Web address'}</td>
                      <td>{j.last_status ? <Badge tone={tone(j.last_status)}>{j.last_status}</Badge> : <span className="muted">—</span>} <span className="muted small">{j.last_run_at ? when(j.last_run_at) : ''}</span></td>
                      <td className="muted">{j.enabled ? when(j.next_run_at) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          )}
          {!sel && kind === 'hooks' && (
            !hooks ? <Skeleton lines={4} /> : hooks.length === 0 ? (
              <Empty icon={<IconHook size={26} />} title="No webhooks yet" action={<button className="btn primary small" onClick={() => setSel({ kind: 'new-hook' })}><IconPlus size={14} /> New webhook</button>}>
                <p className="muted">A webhook tells another service when rows are added, changed or deleted in a table — signed, and retried if it fails.</p>
              </Empty>
            ) : (
              <table className="grid clickable">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Table</th>
                    <th>On</th>
                    <th>Sends to</th>
                    <th>Deliveries</th>
                  </tr>
                </thead>
                <tbody>
                  {hooks.map((h) => (
                    <tr key={h.id} tabIndex={0} onClick={() => setSel({ kind: 'hook', id: h.id })} onKeyDown={(e) => e.key === 'Enter' && setSel({ kind: 'hook', id: h.id })}>
                      <td dir="auto">
                        <b>{h.name}</b> {!h.enabled && <Badge tone="muted">off</Badge>}
                      </td>
                      <td className="mono">{h.table_name}</td>
                      <td className="muted">{h.events.map((e) => ({ INSERT: 'added', UPDATE: 'changed', DELETE: 'deleted' })[e]).join(', ')}</td>
                      <td className="muted mono">{h.target === 'function' ? h.function_name : h.url}</td>
                      <td>{h.failed ? <Badge tone="bad">{h.failed} failed</Badge> : h.pending ? <Badge tone="warn">{h.pending} waiting</Badge> : <Badge tone="ok">ok</Badge>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )
          )}
          {sel?.kind === 'new-job' && (
            <JobEditor key="new" meta={meta} onSaved={async (id) => { await load(); setSel({ kind: 'job', id }); }} />
          )}
          {sel?.kind === 'job' && <JobView key={sel.id} id={sel.id} meta={meta} onChanged={load} onDeleted={async () => { setSel(null); await load(); }} />}
          {sel?.kind === 'new-hook' && (
            <HookEditor key="new" meta={meta} onSaved={async (id, secret) => { await load(); setSel({ kind: 'hook', id }); setNewSecret(secret); }} />
          )}
          {sel?.kind === 'hook' && <HookView key={sel.id} id={sel.id} meta={meta} onChanged={load} onDeleted={async () => { setSel(null); await load(); }} />}
        </div>
      </div>
      {newSecret && (
        <Modal title="Webhook signing secret" onClose={() => setNewSecret(null)}>
          <p className="muted small">
            Every delivery carries <code>X-HSE-Signature</code>. Use this secret in the receiver to check the call really comes from your stack. You can reveal it again later
            (it's logged).
          </p>
          <CopyField value={newSecret} />
        </Modal>
      )}
    </div>
  );
}

// ================================================================ jobs
function HeadersEditor({ value, onChange }: { value: Record<string, string>; onChange: (v: Record<string, string>) => void }) {
  const rows = Object.entries(value);
  const set = (list: [string, string][]) => onChange(Object.fromEntries(list));
  return (
    <div className="headers-editor">
      {rows.map(([k, v], i) => (
        <div key={i} className="add-rule">
          <input placeholder="Header" value={k} onChange={(e) => set(rows.map((r, j) => (j === i ? [e.target.value, r[1]] : r)))} />
          <input placeholder="Value" value={v} onChange={(e) => set(rows.map((r, j) => (j === i ? [r[0], e.target.value] : r)))} />
          <button className="icon-btn danger" onClick={() => set(rows.filter((_, j) => j !== i))} aria-label="Remove header">
            <IconClose size={14} />
          </button>
        </div>
      ))}
      <button className="btn small ghost" onClick={() => set([...rows, ['', '']])}>
        <IconPlus size={14} /> Header
      </button>
    </div>
  );
}

function SchedulePreview({ schedule, timezone }: { schedule: string; timezone: string }) {
  const [p, setP] = useState<{ runs?: string[]; error?: string } | null>(null);
  useEffect(() => {
    const t = setTimeout(() => {
      api.post<{ runs?: string[]; error?: string }>('/api/jobs/preview', { schedule, timezone }).then(setP).catch(() => setP(null));
    }, 300);
    return () => clearTimeout(t);
  }, [schedule, timezone]);
  if (!p) return null;
  if (p.error) return <p className="text-bad small">{p.error}</p>;
  return (
    <p className="muted small">
      Next runs: {p.runs?.slice(0, 3).map((r) => new Date(r).toLocaleString()).join(' · ')}
    </p>
  );
}

function JobEditor({ job, meta, onSaved }: { job?: Job; meta: { functions: string[]; timezones: string[] }; onSaved: (id: string) => void }) {
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [f, setF] = useState({
    name: job?.name ?? '',
    schedule: job?.schedule ?? '0 3 * * *',
    timezone: job?.timezone ?? (meta.timezones.includes(browserTz) ? browserTz : 'UTC'),
    action: (job?.action ?? 'sql') as Action,
    sql: job?.sql ?? "DELETE FROM public.my_table WHERE created_at < now() - interval '30 days';",
    function_name: job?.function_name ?? meta.functions[0] ?? '',
    method: job?.method ?? 'POST',
    url: job?.url ?? '',
    headers: job?.headers ?? {},
    body: job?.body ?? '',
    timeout_s: job?.timeout_s ?? 30,
    enabled: job?.enabled ?? true,
  });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const up = (p: Partial<typeof f>) => setF({ ...f, ...p });
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      if (job) {
        await api.put(`/api/jobs/${job.id}`, f);
        onSaved(job.id);
      } else {
        const r = await api.post<{ id: string }>('/api/jobs', f);
        onSaved(r.id);
      }
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="settings">
      {!job && <h2>New scheduled job</h2>}
      <div className="panel">
        <div className="form-grid">
          <Field label="Name">
            <input value={f.name} onChange={(e) => up({ name: e.target.value.toLowerCase() })} placeholder="nightly-cleanup" />
          </Field>
          <Field label="Time zone">
            <select value={f.timezone} onChange={(e) => up({ timezone: e.target.value })}>
              {meta.timezones.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="When" hint="minute hour day-of-month month weekday">
          <div className="input-row">
            <input className="mono" value={f.schedule} onChange={(e) => up({ schedule: e.target.value })} />
            <select value="" onChange={(e) => e.target.value && up({ schedule: e.target.value })} style={{ maxWidth: 230 }}>
              <option value="">Presets…</option>
              {PRESETS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </select>
          </div>
        </Field>
        <SchedulePreview schedule={f.schedule} timezone={f.timezone} />
      </div>
      <div className="panel">
        <h3>What it does</h3>
        <div className="segmented">
          {(['sql', 'function', 'url'] as Action[]).map((a) => (
            <button key={a} className={f.action === a ? 'active' : ''} onClick={() => up({ action: a })}>
              {a === 'sql' ? 'Run SQL' : a === 'function' ? 'Call a function' : 'Call a URL'}
            </button>
          ))}
        </div>
        {f.action === 'sql' && (
          <Field label="SQL" hint="Runs as service_role: full access to your data (not the database owner).">
            <textarea className="code-input small-code" spellCheck={false} value={f.sql} onChange={(e) => up({ sql: e.target.value })} />
          </Field>
        )}
        {f.action === 'function' && (
          <Field label="Function" hint="Called with the service key, so any access setting works.">
            <select value={f.function_name} onChange={(e) => up({ function_name: e.target.value })}>
              {meta.functions.length === 0 && <option value="">No functions yet</option>}
              {meta.functions.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </Field>
        )}
        {f.action === 'url' && (
          <Field label="URL" hint="Public addresses only (internal ones are blocked).">
            <input value={f.url} onChange={(e) => up({ url: e.target.value })} placeholder="https://api.example.com/daily-report" />
          </Field>
        )}
        {f.action !== 'sql' && (
          <>
            <div className="form-grid">
              <Field label="Method">
                <select value={f.method} onChange={(e) => up({ method: e.target.value })}>
                  {['POST', 'GET', 'PUT', 'PATCH', 'DELETE'].map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
              </Field>
              <div />
            </div>
            <Field label="Headers (optional)">
              <HeadersEditor value={f.headers} onChange={(headers) => up({ headers })} />
            </Field>
            {f.method !== 'GET' && f.method !== 'DELETE' && (
              <Field label="Body (optional)">
                <textarea className="code-input small-code" spellCheck={false} value={f.body} onChange={(e) => up({ body: e.target.value })} placeholder='{ "report": "daily" }' />
              </Field>
            )}
          </>
        )}
        <div className="form-grid">
          <Field label="Time limit (seconds)" hint="1–300">
            <input type="number" min={1} max={300} value={f.timeout_s} onChange={(e) => up({ timeout_s: Number(e.target.value) })} />
          </Field>
          <label className="check" style={{ alignSelf: 'center' }}>
            <input type="checkbox" checked={f.enabled} onChange={(e) => up({ enabled: e.target.checked })} /> Enabled
          </label>
        </div>
        <ErrorBox error={error} />
        <div>
          <button className="btn primary" disabled={busy} onClick={save}>
            {job ? 'Save changes' : 'Create job'}
          </button>
        </div>
      </div>
    </div>
  );
}

function JobView({ id, meta, onChanged, onDeleted }: { id: string; meta: { functions: string[]; timezones: string[] }; onChanged: () => void; onDeleted: () => void }) {
  const [d, setD] = useState<{ job: Job; runs: Run[] } | null>(null);
  const [tab, setTab] = useState<'history' | 'settings'>('history');
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setD(await api.get(`/api/jobs/${id}`));
    } catch (e) {
      setError(msg(e));
    }
  }, [id]);
  useEffect(() => {
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [load]);
  if (!d) return error ? <ErrorBox error={error} /> : <Skeleton lines={5} />;
  const j = d.job;
  return (
    <>
      <header className="page-head">
        <div>
          <h2>{j.name}</h2>
          <p className="muted small">
            {j.enabled ? <Badge tone="ok">On</Badge> : <Badge tone="muted">Off</Badge>} <code>{j.schedule}</code> ({j.timezone}) ·{' '}
            {j.action === 'sql' ? 'SQL' : j.action === 'function' ? `function ${j.function_name}` : 'URL'} · next: {when(j.next_run_at)}
          </p>
        </div>
        <div className="toolbar">
          <button
            className="btn primary"
            onClick={async () => {
              await api.post(`/api/jobs/${id}/run`);
              toast('Started — it shows in the history in a moment.');
              setTimeout(load, 1500);
            }}
          >
            <IconPlay size={14} /> Run now
          </button>
          <button
            className="btn ghost danger"
            onClick={async () => {
              if (!(await confirm(`Delete job ${j.name}?`))) return;
              await api.del(`/api/jobs/${id}`);
              onDeleted();
            }}
          >
            Delete
          </button>
        </div>
      </header>
      <div className="tabs">
        <button className={tab === 'history' ? 'active' : ''} onClick={() => setTab('history')}>
          History
        </button>
        <button className={tab === 'settings' ? 'active' : ''} onClick={() => setTab('settings')}>
          Settings
        </button>
      </div>
      {tab === 'history' &&
        (d.runs.length === 0 ? (
          <p className="muted">No runs yet. Use “Run now” to try it.</p>
        ) : (
          <div className="grid-wrap">
            <table className="grid">
              <thead>
                <tr>
                  <th style={{ width: 190 }}>Started</th>
                  <th style={{ width: 90 }}>Status</th>
                  <th style={{ width: 90 }}>By</th>
                  <th style={{ width: 90 }}>Took</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {d.runs.map((r) => (
                  <tr key={r.id}>
                    <td>{when(r.started_at)}</td>
                    <td>
                      <Badge tone={tone(r.status)}>{r.status}</Badge>
                    </td>
                    <td className="muted">{r.trigger}</td>
                    <td className="muted">{r.duration_ms !== null ? `${r.duration_ms} ms` : '…'}</td>
                    <td title={r.message ?? ''}>{r.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      {tab === 'settings' && (
        <JobEditor
          job={j}
          meta={meta}
          onSaved={() => {
            toast('Saved.');
            load();
            onChanged();
          }}
        />
      )}
    </>
  );
}

// ================================================================ webhooks
function HookEditor({ hook, meta, onSaved }: { hook?: Hook; meta: { tables: string[]; functions: string[] }; onSaved: (id: string, secret: string | null) => void }) {
  const [f, setF] = useState({
    name: hook?.name ?? '',
    table_name: hook?.table_name ?? meta.tables[0] ?? '',
    events: hook?.events ?? ['INSERT'],
    target: hook?.target ?? ('function' as 'function' | 'url'),
    function_name: hook?.function_name ?? meta.functions[0] ?? '',
    url: hook?.url ?? '',
    method: hook?.method ?? 'POST',
    headers: hook?.headers ?? {},
    timeout_s: hook?.timeout_s ?? 10,
    enabled: hook?.enabled ?? true,
  });
  const [error, setError] = useState<string | null>(null);
  const up = (p: Partial<typeof f>) => setF({ ...f, ...p });
  const toggle = (e: string) => up({ events: f.events.includes(e) ? f.events.filter((x) => x !== e) : [...f.events, e] });
  const save = async () => {
    setError(null);
    try {
      if (hook) {
        await api.put(`/api/webhooks/${hook.id}`, f);
        onSaved(hook.id, null);
      } else {
        const r = await api.post<{ id: string; secret: string }>('/api/webhooks', f);
        onSaved(r.id, r.secret);
      }
    } catch (e) {
      setError(msg(e));
    }
  };
  return (
    <div className="settings">
      {!hook && <h2>New webhook</h2>}
      <div className="panel">
        <div className="form-grid">
          <Field label="Name">
            <input value={f.name} onChange={(e) => up({ name: e.target.value.toLowerCase() })} placeholder="new-order" />
          </Field>
          <Field label="Table">
            <select value={f.table_name} onChange={(e) => up({ table_name: e.target.value })}>
              {meta.tables.length === 0 && <option value="">No tables yet</option>}
              {meta.tables.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </Field>
        </div>
        <Field label="When a row is…">
          <div className="toolbar">
            {[['INSERT', 'added'], ['UPDATE', 'changed'], ['DELETE', 'deleted']].map(([e, l]) => (
              <label key={e} className="check">
                <input type="checkbox" checked={f.events.includes(e!)} onChange={() => toggle(e!)} /> {l}
              </label>
            ))}
          </div>
        </Field>
        <Field label="Send it to">
          <div className="segmented">
            <button className={f.target === 'function' ? 'active' : ''} onClick={() => up({ target: 'function' })}>
              A function
            </button>
            <button className={f.target === 'url' ? 'active' : ''} onClick={() => up({ target: 'url' })}>
              A URL
            </button>
          </div>
        </Field>
        {f.target === 'function' ? (
          <Field label="Function" hint="Called with the service key, so any access setting works.">
            <select value={f.function_name} onChange={(e) => up({ function_name: e.target.value })}>
              {meta.functions.length === 0 && <option value="">No functions yet</option>}
              {meta.functions.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </Field>
        ) : (
          <Field label="URL" hint="Public addresses only (internal ones are blocked).">
            <input value={f.url} onChange={(e) => up({ url: e.target.value })} placeholder="https://hooks.example.com/orders" />
          </Field>
        )}
        <Field label="Headers (optional)" hint={f.target === 'function' ? 'Sent with every delivery. The service key is added for you.' : 'Sent with every delivery.'}>
          <HeadersEditor value={f.headers} onChange={(headers) => up({ headers })} />
        </Field>
        <div className="form-grid">
          <Field label="Time limit (seconds)" hint="1–30. Failed deliveries are retried 6 times over ~1.5 h.">
            <input type="number" min={1} max={30} value={f.timeout_s} onChange={(e) => up({ timeout_s: Number(e.target.value) })} />
          </Field>
          <label className="check" style={{ alignSelf: 'center' }}>
            <input type="checkbox" checked={f.enabled} onChange={(e) => up({ enabled: e.target.checked })} /> Enabled
          </label>
        </div>
        <ErrorBox error={error} />
        <div>
          <button className="btn primary" onClick={save}>
            {hook ? 'Save changes' : 'Create webhook'}
          </button>
        </div>
      </div>
    </div>
  );
}

const VERIFY_SNIPPET = `// In the receiving function: check the call came from your stack
import { createHmac, timingSafeEqual } from 'node:crypto';
Deno.serve(async (req) => {
  const body = await req.text();
  const [t, v1] = (req.headers.get('x-hse-signature') ?? '').split(',').map((p) => p.split('=')[1]);
  const want = createHmac('sha256', Deno.env.get('WEBHOOK_SECRET')!).update(\`\${t}.\${body}\`).digest('hex');
  if (!v1 || v1.length !== want.length || !timingSafeEqual(Buffer.from(v1), Buffer.from(want))) {
    return new Response('bad signature', { status: 401 });
  }
  const { type, table, record, old_record } = JSON.parse(body);
  // …
  return new Response('ok');
});`;

function HookView({ id, meta, onChanged, onDeleted }: { id: string; meta: { tables: string[]; functions: string[] }; onChanged: () => void; onDeleted: () => void }) {
  const [d, setD] = useState<{ webhook: Hook; events: Delivery[] } | null>(null);
  const [tab, setTab] = useState<'deliveries' | 'settings' | 'verify'>('deliveries');
  const [secret, setSecret] = useState<string | null>(null);
  const [payload, setPayload] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setD(await api.get(`/api/webhooks/${id}`));
    } catch (e) {
      setError(msg(e));
    }
  }, [id]);
  useEffect(() => {
    load();
    const t = setInterval(load, 4000);
    return () => clearInterval(t);
  }, [load]);
  if (!d) return error ? <ErrorBox error={error} /> : <Skeleton lines={5} />;
  const h = d.webhook;
  return (
    <>
      <header className="page-head">
        <div>
          <h2>{h.name}</h2>
          <p className="muted small">
            {h.enabled ? <Badge tone="ok">On</Badge> : <Badge tone="muted">Off</Badge>} <b>{h.table_name}</b> ·{' '}
            {h.events.map((e) => ({ INSERT: 'added', UPDATE: 'changed', DELETE: 'deleted' })[e]).join(', ')} →{' '}
            {h.target === 'function' ? `function ${h.function_name}` : h.url}
          </p>
        </div>
        <div className="toolbar">
          <button
            className="btn primary"
            onClick={async () => {
              await api.post(`/api/webhooks/${id}/test`);
              toast('Test event sent.');
              setTimeout(load, 1500);
            }}
          >
            Send test event
          </button>
          <button
            className="btn ghost danger"
            onClick={async () => {
              if (!(await confirm(`Delete webhook ${h.name}? Its delivery history is removed too.`))) return;
              await api.del(`/api/webhooks/${id}`);
              onDeleted();
            }}
          >
            Delete
          </button>
        </div>
      </header>
      <div className="tabs">
        {(['deliveries', 'settings', 'verify'] as const).map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {t === 'deliveries' ? 'Deliveries' : t === 'settings' ? 'Settings' : 'Signing secret'}
          </button>
        ))}
      </div>
      {tab === 'deliveries' &&
        (d.events.length === 0 ? (
          <p className="muted">Nothing sent yet. Change a row in {h.table_name}, or use “Send test event”.</p>
        ) : (
          <div className="grid-wrap">
            <table className="grid">
              <thead>
                <tr>
                  <th style={{ width: 190 }}>Time</th>
                  <th style={{ width: 90 }}>Change</th>
                  <th style={{ width: 100 }}>Status</th>
                  <th style={{ width: 80 }}>Tries</th>
                  <th style={{ width: 70 }}>Code</th>
                  <th>Problem</th>
                  <th style={{ width: 150 }} />
                </tr>
              </thead>
              <tbody>
                {d.events.map((e) => (
                  <tr key={e.id}>
                    <td>{when(e.created_at)}</td>
                    <td className="mono">{e.type}</td>
                    <td>
                      <Badge tone={tone(e.status)}>{e.status}</Badge>
                    </td>
                    <td className="muted">{e.attempts}</td>
                    <td className="muted">{e.last_status_code ?? ''}</td>
                    <td title={e.last_error ?? ''}>
                      {e.last_error ?? ''}
                      {e.status === 'pending' && e.attempts > 0 ? ` · retry ${when(e.next_attempt_at)}` : ''}
                    </td>
                    <td className="right nowrap">
                      <button className="btn small ghost" onClick={() => setPayload(e.payload)}>
                        Data
                      </button>
                      {e.status === 'failed' && (
                        <button
                          className="btn small"
                          onClick={async () => {
                            await api.post(`/api/webhooks/${id}/events/${e.id}/retry`);
                            setTimeout(load, 1200);
                          }}
                        >
                          Retry
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      {tab === 'settings' && (
        <HookEditor
          hook={h}
          meta={meta}
          onSaved={() => {
            toast('Saved.');
            load();
            onChanged();
          }}
        />
      )}
      {tab === 'verify' && (
        <div className="settings">
          <div className="panel">
            <h3>Signing secret</h3>
            <p className="muted small">
              Every delivery has <code>X-HSE-Signature: t=&lt;time&gt;,v1=&lt;HMAC-SHA256 of "t.body"&gt;</code>. Keep the secret in the receiver (for a function: a secret named{' '}
              <code>WEBHOOK_SECRET</code>).
            </p>
            {secret ? <CopyField value={secret} /> : <code>{h.secret_hint}</code>}
            <div className="toolbar">
              <button className="btn small" onClick={async () => setSecret((await api.post<{ secret: string }>(`/api/webhooks/${id}/secret`, {})).secret)}>
                Reveal
              </button>
              <button
                className="btn small ghost danger"
                onClick={async () => {
                  if (!(await confirm('Make a new secret? Receivers using the old one will reject deliveries until updated.'))) return;
                  setSecret((await api.post<{ secret: string }>(`/api/webhooks/${id}/secret`, { rotate: true })).secret);
                }}
              >
                Make a new secret
              </button>
            </div>
          </div>
          <div className="panel">
            <h3>Checking it in a function</h3>
            <pre className="code-output">{VERIFY_SNIPPET}</pre>
          </div>
        </div>
      )}
      {payload && (
        <Modal title="Delivered data" onClose={() => setPayload(null)} wide>
          <pre className="code-output">{(() => {
            try {
              return JSON.stringify(JSON.parse(payload), null, 2);
            } catch {
              return payload;
            }
          })()}</pre>
        </Modal>
      )}
    </>
  );
}
