import { useEffect, useState } from 'react';
import { api } from '../api';
import { CopyField, ErrorBox, Skeleton } from '../ui/kit';
import { ListPane, Split } from '../ui/layout';
import { hashParts } from '../ui/palette';
import { IconBell, IconDatabase, IconGlobe, IconInfo, IconKey, IconProjects, IconServers, IconUsers, IconSpark } from '../ui/icons';
import { inApp, openServers } from '../app-shell';
import { AiAccess } from './AiAccess';
import { ProjectsPanel } from '../ui/projects';
import { Alerts } from './Alerts';
import { SigningKeys } from './SigningKeys';
import { Admins } from './Admins';
import { BackLink } from '../ui/back';

interface SettingsData {
  apiUrl: string;
  restUrl: string;
  authUrl: string;
  anonKey: string;
  serviceKeyPreview: string;
  environment: string;
}
interface Migration {
  version: string;
  applied_at: string;
}
interface Activity {
  created_at: string;
  action: string;
  target: string | null;
  ip: string | null;
  admin: string | null;
}

type Section = 'connect' | 'keys' | 'admins' | 'projects' | 'servers' | 'alerts' | 'ai' | 'migrations' | 'activity';
export const SECTIONS: { id: Section; label: string; icon: typeof IconKey; hint: string; group?: 'where' | 'log' }[] = [
  { id: 'connect', label: 'Connect your app', icon: IconGlobe, hint: 'Project URL, public key, endpoints' },
  { id: 'keys', label: 'Secret key', icon: IconKey, hint: 'Server-side only' },
  { id: 'admins', label: 'Admins', icon: IconUsers, hint: 'Who can open this dashboard: invite, password links, remove' },
  { id: 'ai', label: 'AI assistants', icon: IconSpark, hint: 'MCP keys for AI tools' },
  // below a line: the projects and servers, and their upgrades
  { id: 'projects', label: 'All projects', icon: IconProjects, hint: 'Every project on this server: new, import, restore', group: 'where' },
  { id: 'servers', label: 'Servers', icon: IconServers, hint: 'This server, and your other HSE - BEnd servers', group: 'where' },
  { id: 'migrations', label: 'Database migrations', icon: IconDatabase, hint: 'Your SQL files and stack upgrades', group: 'where' },
  // below another line: what happened, and who is told when something breaks
  { id: 'alerts', label: 'Alerts', icon: IconBell, hint: 'Email / WhatsApp when something breaks', group: 'log' },
  { id: 'activity', label: 'Activity log', icon: IconInfo, hint: 'Everything done in this dashboard', group: 'log' },
];

export function Settings() {
  const fromHash = (): Section => {
    const [, sec] = hashParts();
    return SECTIONS.some((x) => x.id === sec) ? (sec as Section) : 'connect';
  };
  const [section, setSection] = useState<Section>(fromHash);
  useEffect(() => {
    const on = () => setSection(fromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const go = (id: Section) => {
    setSection(id);
    history.replaceState(null, '', `#settings/${id}`);
  };
  const [s, setS] = useState<SettingsData | null>(null);
  const [serviceKey, setServiceKey] = useState<string | null>(null);
  const [activity, setActivity] = useState<Activity[]>([]);
  const [migrations, setMigrations] = useState<{ platform: Migration[]; project: Migration[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.get<SettingsData>('/api/settings').then(setS).catch((e) => setError(e.message));
    api
      .get<{ events: Activity[] }>('/api/activity')
      .then((d) => setActivity(d.events))
      .catch(() => {});
    api
      .get<{ platform: Migration[]; project: Migration[] }>('/api/migrations')
      .then(setMigrations)
      .catch(() => {});
  }, []);

  const current = SECTIONS.find((x) => x.id === section)!;
  return (
    <Split>
      <ListPane id="settings" initial={230}>
        <div className="list-head">
          <span className="list-title">API & Settings</span>
        </div>
        {SECTIONS.map((x, i) => [
          x.group && x.group !== SECTIONS[i - 1]?.group && <div key={`line-${x.group}`} className="list-divider" role="separator" />,
          <button key={x.id} className={`list-item ${section === x.id ? 'active' : ''}`} onClick={() => go(x.id)}>
            <span className="list-item-name">
              <x.icon size={15} className="list-ico" /> {x.label}
            </span>
          </button>,
        ])}
      </ListPane>
      <div className="detail-pane">
        <div className="page">
          <header className="page-head">
            <div>
              <BackLink />
              <h1>{current.label}</h1>
              <p className="muted">{current.hint}</p>
            </div>
          </header>
          <ErrorBox error={error} />
          {!s && <Skeleton lines={5} />}
          {s && (
            <div className="settings">
              {section === 'connect' && (
                <>
                  <section className="panel">
                    <h3>Project URL</h3>
                    <p className="muted small">Use this as the "Supabase URL" in your app or FlutterFlow.</p>
                    <CopyField value={s.apiUrl} />
                  </section>
                  <section className="panel">
                    <h3>Public key (anon)</h3>
                    <p className="muted small">Safe to put in apps and websites. Access rules (RLS) protect your data.</p>
                    <CopyField value={s.anonKey} />
                  </section>
                  <section className="panel">
                    <h3>Endpoints</h3>
                    <div className="kv">
                      <span>REST</span>
                      <code>{s.restUrl}</code>
                      <span>Auth</span>
                      <code>{s.authUrl}</code>
                      <span>Environment</span>
                      <code>{s.environment}</code>
                    </div>
                  </section>
                </>
              )}
              {section === 'keys' && (
                <section className="panel danger-panel">
                  <h3>Secret key (service_role)</h3>
                  <p className="muted small">
                    Bypasses all access rules. <b>Never</b> put it in an app or website — server-side only. Revealing it is logged.
                  </p>
                  {serviceKey ? (
                    <CopyField value={serviceKey} />
                  ) : (
                    <div className="copy-field">
                      <code>{s.serviceKeyPreview}</code>
                      <button
                        className="btn small danger"
                        onClick={() =>
                          api
                            .post<{ serviceKey: string }>('/api/settings/reveal-service-key')
                            .then((d) => setServiceKey(d.serviceKey))
                            .catch((e) => setError(e.message))
                        }
                      >
                        Reveal
                      </button>
                    </div>
                  )}
                </section>
              )}
              {section === 'keys' && <SigningKeys />}
              {section === 'projects' && <ProjectsPanel />}
              {section === 'servers' && (
                <section className="panel">
                  <div className="kv">
                    <span className="muted">This server</span>
                    <code>{window.location.host}</code>
                  </div>
                  {inApp() ? (
                    <>
                      <p className="small">Your other servers and the app lock are in the app's server list. Open a server to switch; each keeps its own sign-in.</p>
                      <div className="row-actions">
                        <button className="btn primary small" onClick={openServers}>
                          <IconServers size={14} /> Open the server list
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <p className="small">
                        Several HSE - BEnd servers (for example a test one and a live one)? The HSE BEnd app keeps them all in one
                        place, with alerts, on Mac, Android and iPhone.
                      </p>
                      <div className="row-actions">
                        <a className="btn small" href="#about">
                          Get the app
                        </a>
                      </div>
                    </>
                  )}
                </section>
              )}
              {section === 'alerts' && <Alerts />}
              {section === 'admins' && <Admins />}
              {section === 'ai' && <AiAccess />}
              {section === 'migrations' && (
                <section className="panel">
                  <p className="muted small">
                    Your project's SQL files (from <code>PROJECT_MIGRATIONS_DIR</code>) are applied once each, in order, on every{' '}
                    <code>docker compose up</code>. Check progress with <code>docker compose logs db-project-migrate</code>.
                  </p>
                  <table className="grid">
                    <thead>
                      <tr>
                        <th>Project migration</th>
                        <th>Applied</th>
                      </tr>
                    </thead>
                    <tbody>
                      {(migrations?.project ?? []).map((m) => (
                        <tr key={m.version}>
                          <td className="mono">{m.version}</td>
                          <td className="muted small">{new Date(m.applied_at).toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {migrations && migrations.project.length === 0 && <p className="muted small">None applied yet.</p>}
                  <p className="muted small">
                    Stack upgrades applied: {migrations?.platform.map((m) => m.version.replace('.sql', '')).join(', ') || '—'}
                  </p>
                </section>
              )}
              {section === 'activity' && (
                <section className="panel">
                  <table className="grid fit">
                    <colgroup>
                      <col style={{ width: '27%' }} />
                      <col style={{ width: '20%' }} />
                      <col />
                      <col style={{ width: '15%' }} />
                    </colgroup>
                    <thead>
                      <tr>
                        <th>When</th>
                        <th>What</th>
                        <th>On</th>
                        <th>Who</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activity.slice(0, 200).map((a, i) => (
                        <tr key={i}>
                          <td className="muted small nowrap">{new Date(a.created_at).toLocaleString()}</td>
                          <td>{a.action.startsWith('ai_') ? <span className="text-warn">AI · {a.action.slice(3)}</span> : a.action}</td>
                          <td className="muted small mono" dir="auto" title={a.target ?? ''}>{a.target ?? ''}</td>
                          <td className="muted small" title={a.admin ?? ''}>{a.admin ?? (a.action.startsWith('ai_') ? 'AI key' : '')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </Split>
  );
}
