// Overview: one calm screen — is everything fine, what's in the project, what needs a look, what changed.
import { useEffect, useState, type ReactNode } from 'react';
import { api, currentEnvRef } from '../api';
import { Badge, ErrorBox, PRODUCT_NAME, Skeleton, prettySize } from '../ui/kit';
import { useStored } from '../ui/layout';
import { KIND_LABEL, ProjectsRow, selectedEnv, useProjects } from '../ui/projects';
import { BackLink } from '../ui/back';
import {
  IconCheckCircle,
  IconCircle,
  IconClose,
  IconChevronRight,
  IconDatabase,
  IconLive,
  IconPlus,
  IconSql,
  IconStorage,
  IconTables,
  IconUsers,
  IconWarning,
} from '../ui/icons';

interface OverviewData {
  services: Record<string, boolean>;
  stats: {
    users: number;
    tables: number;
    files: number;
    files_size: number;
    db_size: number;
    connections: number;
    realtime_connections: number | null;
    pg_version: string;
  } | null;
}
interface SecurityIssue {
  level: 'high' | 'warn';
  object: string;
  problem: string;
  fix: string;
}
interface Problem {
  key: string;
  title: string;
  since: string;
}
interface Activity {
  created_at: string;
  action: string;
  target: string | null;
  admin: string | null;
}

const LABELS: Record<string, string> = {
  database: 'Database',
  auth: 'Auth',
  rest: 'Data API',
  storage: 'Storage',
  cache: 'Cache',
  gateway: 'Gateway',
  functions: 'Functions',
  scheduler: 'Jobs & webhooks',
  realtime: 'Realtime',
  messaging: 'Messaging',
};

/** "table_created" → "Table created"; AI actions are marked. */
function actionText(a: string): string {
  const ai = a.startsWith('ai_');
  const t = (ai ? a.slice(3) : a).replace(/_/g, ' ');
  return `${ai ? 'AI · ' : ''}${t.charAt(0).toUpperCase()}${t.slice(1)}`;
}
function ago(iso: string): string {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
}

export function Overview({ projectName }: { projectName?: string }) {
  const [data, setData] = useState<OverviewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<SecurityIssue[] | null>(null);
  const [problems, setProblems] = useState<Problem[]>([]);
  const [activity, setActivity] = useState<Activity[] | null>(null);
  const [projects] = useProjects();
  const sel = projects ? selectedEnv(projects) : null;

  useEffect(() => {
    const load = () => api.get<OverviewData>('/api/overview').then(setData).catch((e) => setError(e.message));
    load();
    api.get<{ issues: SecurityIssue[] }>('/api/security-check').then((r) => setIssues(r.issues)).catch(() => setIssues([]));
    api.get<{ problems: Problem[] }>('/api/alerts').then((r) => setProblems(r.problems)).catch(() => undefined);
    api.get<{ events: Activity[] }>('/api/activity').then((r) => setActivity(r.events.slice(0, 8))).catch(() => setActivity([]));
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, []);

  const services = data ? Object.entries(data.services) : [];
  const down = services.filter(([, ok]) => !ok).map(([k]) => LABELS[k] ?? k);
  const status = !data
    ? 'Checking services…'
    : down.length === 0
      ? 'Everything is running.'
      : `${down.length === 1 ? `${down[0]} is` : `${down.slice(0, -1).join(', ')} and ${down.at(-1)} are`} not answering.`;
  const s = data?.stats;
  const fmt = (v: unknown) => (v === undefined || v === null ? '—' : typeof v === 'number' ? v.toLocaleString() : String(v));
  const attention = (issues?.length ?? 0) + problems.length;

  return (
    <div className="page ov">
      <header className="ov-head">
        <div>
          <BackLink />
          <h1 className="ov-title" dir="auto">
            {sel?.project.name || projectName?.trim() || PRODUCT_NAME}
            {sel && sel.env.kind !== 'production' && (
              <span className={`ov-title-env ${sel.env.kind}`}>{KIND_LABEL[sel.env.kind]}</span>
            )}
          </h1>
          <div className={`ov-status ${down.length ? 'bad' : ''}`}>
            <span className={`lamp ${!data ? 'wait' : down.length ? 'bad' : ''}`} />
            {status}
          </div>
        </div>
        <div className="ov-actions">
          <a className="btn small" href="#tables/+new">
            <IconPlus size={14} /> Table
          </a>
          <button className="btn small" onClick={() => window.dispatchEvent(new Event('hse:sql-open'))}>
            <IconSql size={14} /> SQL
          </button>
          <span className="ov-hint">
            <kbd>⌘ K</kbd> jump anywhere
          </span>
        </div>
      </header>
      <ErrorBox error={error} />

      {data && issues && sel && (
        <GettingStarted
          envKey={currentEnvRef() || 'main'}
          steps={[
            { done: (s?.tables ?? 0) > 0, title: 'Make your first table', detail: 'Table Editor → New table, or ask an AI assistant.', href: '#tables/+new' },
            {
              done: (s?.tables ?? 0) > 0 && !issues.some((i) => i.level === 'high'),
              title: 'Protect your tables with access rules',
              detail: 'Decide who may read and change each table. Without rules, apps can’t reach it.',
              href: '#rules',
            },
            { done: (s?.users ?? 0) > 0, title: 'Add your first user', detail: 'Or let people sign up from your app.', href: '#users' },
            { done: false, manual: true, title: 'Connect your app', detail: 'Copy the address and the public key into your app.', href: '#settings/connect' },
            {
              done: sel.project.environments.some((e) => e.kind === 'dev'),
              title: 'Add a dev environment',
              detail: 'Try changes safely, then move them to production (Changes).',
              href: '#project',
            },
          ]}
        />
      )}

      <ProjectsRow projects={projects} />

      <div className="ov-tiles">
        <Tile href="#users" icon={<IconUsers size={18} />} value={fmt(s?.users)} label="Users" />
        <Tile href="#tables" icon={<IconTables size={18} />} value={fmt(s?.tables)} label="Tables" />
        <Tile href="#storage" icon={<IconStorage size={18} />} value={fmt(s?.files)} label={`Files${s?.files_size ? ` · ${prettySize(s.files_size)}` : ''}`} />
        <Tile icon={<IconDatabase size={18} />} value={s ? prettySize(s.db_size) : '—'} label="Database" />
        <Tile href="#realtime" icon={<IconLive size={18} />} value={fmt(s?.realtime_connections)} label="Apps live now" />
      </div>

      <div className="ov-cols">
        <section className="ov-card">
          <div className="ov-card-head">
            <h3>Services</h3>
            <span className="muted small">{data ? `${services.length - down.length} of ${services.length} running` : ''}</span>
          </div>
          {!data ? (
            <Skeleton lines={5} />
          ) : (
            <ul className="ov-services">
              {services.map(([k, ok]) => (
                <li key={k} className={ok ? '' : 'bad'}>
                  <span className={`sb-dot ${ok ? '' : 'bad'}`} />
                  {LABELS[k] ?? k}
                  <span className="muted small">{ok ? 'running' : 'not answering'}</span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="ov-card">
          <div className="ov-card-head">
            <h3>Needs a look</h3>
            {attention > 0 && <Badge tone="warn">{attention}</Badge>}
          </div>
          {issues === null ? (
            <Skeleton lines={3} />
          ) : attention === 0 ? (
            <div className="ov-clear">
              <IconCheckCircle size={22} />
              <div>
                <b>All clear</b>
                <div className="muted small">Access rules, functions and alerts have nothing to report.</div>
              </div>
            </div>
          ) : (
            <ul className="ov-list">
              {problems.map((p) => (
                <li key={p.key}>
                  <a href="#settings/alerts">
                    <IconWarning size={15} className="text-bad" />
                    <span>{p.title}</span>
                    <IconChevronRight size={14} className="muted" />
                  </a>
                </li>
              ))}
              {issues.map((i, n) => (
                <li key={n}>
                  <a href="#rules" title={`${i.problem}\nFix: ${i.fix}`}>
                    <IconWarning size={15} className={i.level === 'high' ? 'text-bad' : 'text-warn'} />
                    <span>
                      <b dir="auto">{i.object}</b> <span className="muted">— {i.problem}</span>
                    </span>
                    <IconChevronRight size={14} className="muted" />
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="ov-card wide">
          <div className="ov-card-head">
            <h3>Recent changes</h3>
            <span className="muted small">in this dashboard</span>
          </div>
          {activity === null ? (
            <Skeleton lines={4} />
          ) : activity.length === 0 ? (
            <p className="muted small">Nothing yet. What you and AI assistants change in this dashboard shows up here.</p>
          ) : (
            <ul className="ov-timeline">
              {activity.map((a, i) => (
                <li key={i}>
                  <span className={`ov-tl-dot ${a.action.startsWith('ai_') ? 'ai' : ''}`} />
                  <span className="ov-tl-what">
                    {actionText(a.action)}
                    {a.target && (
                      <span className="muted mono" dir="auto">
                        {' '}
                        {a.target.length > 60 ? `${a.target.slice(0, 60)}…` : a.target}
                      </span>
                    )}
                  </span>
                  <span className="muted small ov-tl-when" title={new Date(a.created_at).toLocaleString()}>
                    {ago(a.created_at)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}

function Tile({ href, icon, value, label }: { href?: string; icon: ReactNode; value: string; label: string }) {
  const body = (
    <>
      <span className="ov-tile-ico">{icon}</span>
      <span className="ov-tile-value">{value}</span>
      <span className="ov-tile-label">{label}</span>
    </>
  );
  return href ? (
    <a className="ov-tile" href={href}>
      {body}
    </a>
  ) : (
    <div className="ov-tile">{body}</div>
  );
}


interface Step {
  done: boolean;
  title: string;
  detail: string;
  href: string;
  /** can't be seen from the data: done once its link was opened */
  manual?: boolean;
}
/** First steps for a new project. Ticks itself from what is really there; hidden once all are done or dismissed. */
function GettingStarted({ envKey, steps }: { envKey: string; steps: Step[] }) {
  const [hidden, setHidden] = useStored(`started:${envKey}:hidden`, false);
  const [opened, setOpened] = useStored<string[]>(`started:${envKey}:opened`, []);
  const isDone = (x: Step) => x.done || (!!x.manual && opened.includes(x.title));
  const done = steps.filter(isDone).length;
  if (hidden || done === steps.length) return null;
  return (
    <section className="ov-card ov-start" aria-label="Getting started">
      <div className="ov-card-head">
        <h3>Getting started</h3>
        <span className="muted small">
          {done} of {steps.length} done
        </span>
        <button
          className="icon-btn"
          title="Hide this list"
          aria-label="Hide this list"
          onClick={() => setHidden(true)}
        >
          <IconClose size={15} />
        </button>
      </div>
      <div className="ov-start-bar" aria-hidden>
        <span style={{ width: `${(done / steps.length) * 100}%` }} />
      </div>
      <ol className="ov-start-list">
        {steps.map((x) => {
          const ok = isDone(x);
          return (
            <li key={x.title} className={ok ? 'done' : ''}>
              <a href={x.href} onClick={() => x.manual && !ok && setOpened([...opened, x.title])}>
                {ok ? <IconCheckCircle size={18} className="text-ok" /> : <IconCircle size={18} className="muted" />}
                <span>
                  <b>{x.title}</b>
                  {!ok && <span className="muted small"> {x.detail}</span>}
                </span>
                {!ok && <IconChevronRight size={14} className="muted" />}
              </a>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
