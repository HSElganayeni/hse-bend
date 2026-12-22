// About: the product and its app, the newer-version check, what's inside, the open-source parts it is built on,
// the donate link and the copyright (all fixed in the code).
import { useEffect, useState } from 'react';
import { api } from '../api';
import { ErrorBox } from '../ui/kit';
import { toast } from '../ui/feedback';
import { IconCheckCircle, IconDownload, IconHeart, IconInfo, IconRules } from '../ui/icons';
import { DONATE_URL, LOGO_URL, PRIVACY_URL, PRODUCT_NAME, RELEASE_STAGE, copyrightLine } from '../ui/brand';
import { inApp, inPhoneApp } from '../app-shell';
import { BackLink } from '../ui/back';

export interface Updates {
  current: string;
  latest: string | null;
  available: boolean;
  notes: string | null;
  date: string | null;
  app: { version: string; mac: string | null; android: string | null; ios: string | null; notes: string | null } | null;
  checkedAt: string | null;
}

export function Logo({ size = 56 }: { size?: number }) {
  return LOGO_URL ? (
    <img src={LOGO_URL} alt={PRODUCT_NAME} width={size} height={size} className="brand-logo" />
  ) : (
    <span className="brand-logo brand-mark" style={{ width: size, height: size, fontSize: size * 0.36 }} aria-label={PRODUCT_NAME}>
      HB
    </span>
  );
}

/** Links that aren't ready yet still show (as "coming soon"). */
const soon = (link: string | null | undefined, note: string) => (e: React.MouseEvent) => {
  if (link) return;
  e.preventDefault();
  toast(note);
};

/** What the product gives each project (short; the details are on GitHub). */
const INSIDE: [string, string][] = [
  ['Database', 'PostgreSQL with a ready API for every table, access rules, functions, triggers and migrations'],
  ['Sign-in', 'Email and password, magic links, Google and Apple, 2-step codes'],
  ['File storage', 'Folders, public and private files, image previews'],
  ['Realtime', 'Apps see changes the moment they happen'],
  ['Functions', 'Your own server code, with secrets kept safe'],
  ['Jobs & webhooks', 'Timed jobs, and calls to other services when data changes'],
  ['Messaging', 'Push notifications, WhatsApp and email'],
  ['Projects', 'Several projects on one server, each with dev / staging / production'],
  ['Backups & alerts', 'Daily and point-in-time backups, email / WhatsApp alerts'],
];

/** Open-source software HSE - BEnd is built on, with thanks. Each keeps its own licence. */
const CREDITS: [string, string][] = [
  ['PostgreSQL', 'https://www.postgresql.org'],
  ['PostgREST', 'https://postgrest.org'],
  ['pgBackRest', 'https://pgbackrest.org'],
  ['SeaweedFS', 'https://github.com/seaweedfs/seaweedfs'],
  ['Valkey', 'https://valkey.io'],
  ['NGINX', 'https://nginx.org'],
  ['Node.js', 'https://nodejs.org'],
  ['Fastify', 'https://fastify.dev'],
  ['React', 'https://react.dev'],
  ['Lucide icons', 'https://lucide.dev'],
  ['restic', 'https://restic.net'],
  ['Docker', 'https://www.docker.com'],
];

export function About() {
  const [u, setU] = useState<Updates | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.get<Updates>('/api/updates').then(setU).catch((e: Error) => setError(e.message));
  }, []);

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <BackLink />
          <h1>About</h1>
          <p className="muted">The product this dashboard runs on.</p>
        </div>
      </header>

      <section className="panel">
        <div className="about-card">
          <Logo />
          <div>
            <h2>{PRODUCT_NAME}</h2>
            <p className="muted">
              Version {u?.current ?? '…'}
              {RELEASE_STAGE && <span className="badge-stage">{RELEASE_STAGE}</span>}
            </p>
            <div className="row-actions about-actions">
              {!inPhoneApp() && (
                <a className="btn small" href={DONATE_URL || undefined} target="_blank" rel="noopener noreferrer" onClick={soon(DONATE_URL, 'Donations open soon.')}>
                  <IconHeart size={14} /> Donate
                </a>
              )}
              <a className="btn small" href={PRIVACY_URL} target="_blank" rel="noopener noreferrer">
                <IconRules size={14} /> Privacy policy
              </a>
            </div>
          </div>
        </div>
        {!inPhoneApp() && (
          <div className="about-app">
            <h3>HSE BEnd app</h3>
            <p className="small">
              The app for Mac, Android and iPhone: all your servers in one place, with alerts.
              {u?.app && <> Latest: <strong>{u.app.version}</strong>.</>}
              {inApp() && ' The app tells you itself when a newer one is out.'}
            </p>
            {u?.app?.notes && <p className="small about-notes">{u.app.notes}</p>}
            <div className="row-actions">
              {(
                [
                  ['Mac', u?.app?.mac],
                  ['Android', u?.app?.android],
                  ['iPhone / iPad', u?.app?.ios],
                ] as const
              ).map(([label, link]) => (
                <a key={label} className="btn small" href={link || undefined} target="_blank" rel="noopener noreferrer" onClick={soon(link, 'Downloads open soon.')}>
                  <IconDownload size={14} /> {label}
                </a>
              ))}
            </div>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3>Updates</h3>
        </div>
        <ErrorBox error={error} />
        {!u ? (
          <p className="muted small">Checking…</p>
        ) : u.available ? (
          <div className="about-update">
            <p>
              <strong>Version {u.latest} is available</strong>
              {u.date && <span className="muted"> · {u.date}</span>}. This server has {u.current}.
            </p>
            {u.notes && <p className="small about-notes">{u.notes}</p>}
            <p className="small">
              To update, run this on the server (it makes a backup first; your data is kept):
            </p>
            <pre className="code-output">sh scripts/deploy.sh</pre>
          </div>
        ) : (
          <p className="with-ico">
            <IconCheckCircle size={16} className="ok-text" />
            {u.latest ? `Up to date (${u.current}).` : 'No update information yet.'}
          </p>
        )}
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3>What's inside</h3>
        </div>
        <dl className="about-inside">
          {INSIDE.map(([name, what]) => (
            <div key={name}>
              <dt>{name}</dt>
              <dd className="muted">{what}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3>Built with open source</h3>
        </div>
        <p className="muted small">With thanks to these projects. Each one keeps its own licence.</p>
        <p className="about-credits">
          {CREDITS.map(([name, url]) => (
            <a key={name} href={url} target="_blank" rel="noopener noreferrer">
              {name}
            </a>
          ))}
        </p>
      </section>

      <footer className="about-foot small muted">
        <IconInfo size={14} /> {copyrightLine()}
      </footer>
    </div>
  );
}
