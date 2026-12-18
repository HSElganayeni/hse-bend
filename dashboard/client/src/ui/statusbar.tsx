// The thin bar along the bottom of every page: what this project is and how it's doing, at a glance.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { IconBell, IconDatabase, IconLive } from './icons';
import { prettySize } from './kit';
import { RELEASE_STAGE } from './brand';
import { EnvChip, selectedEnv, useProjects } from './projects';

interface Status {
  product: { name: string; version: string };
  project: string;
  env: string;
  postgres: string | null;
  dbSize: number | null; // bytes
  connections: number | null;
  realtimeConnections: number | null;
  services: { up: number; total: number; down: string[] };
  alerts: { enabled: boolean; problems: number };
}

export function StatusBar({ admin }: { admin: string }) {
  const [s, setS] = useState<Status | null>(null);
  const [projects] = useProjects();
  const sel = projects ? selectedEnv(projects) : null;
  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .get<Status>('/api/status')
        .then((d) => alive && setS(d))
        .catch(() => undefined);
    load();
    const t = setInterval(load, 15_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  const down = s ? s.services.total - s.services.up : 0;
  return (
    <footer className="statusbar" data-tauri-drag-region aria-label="Project status">
      <span className="sb-item sb-project" dir="auto" title="Project you are working in">
        {sel ? sel.project.name : (s?.project ?? '…')}
      </span>
      {sel && <EnvChip kind={sel.env.kind} title="Environment of this project" />}
      {s && s.env !== 'production' && (
        <span className="sb-env" title="This server runs as a test install (HSE_ENV), not production">
          test install
        </span>
      )}
      <a className={`sb-item ${down ? 'bad' : ''}`} href="#overview" title={down ? `Not answering: ${s?.services.down.join(', ')}` : 'All services answer'}>
        <span className={`sb-dot ${!s ? 'wait' : down ? 'bad' : ''}`} />
        {s ? (down ? `${down} service${down > 1 ? 's' : ''} down` : `${s.services.total} services running`) : 'Checking…'}
      </a>
      {s && (
        <a className={`sb-item ${s.alerts.problems ? 'warn' : ''}`} href="#settings/alerts" title="Alerts">
          <IconBell size={14} />
          {s.alerts.problems ? `${s.alerts.problems} problem${s.alerts.problems > 1 ? 's' : ''}` : s.alerts.enabled ? 'Alerts on' : 'Alerts off'}
        </a>
      )}
      <span className="spacer" />
      {s?.dbSize && (
        <span className="sb-item sb-hide-s" title={`PostgreSQL ${s.postgres ?? ''}`}>
          <IconDatabase size={14} />
          {prettySize(s.dbSize)} · {s.connections} connections
        </span>
      )}
      {s?.realtimeConnections !== null && s?.realtimeConnections !== undefined && (
        <span className="sb-item sb-hide-s" title="Apps connected to Realtime now">
          <IconLive size={14} />
          {s.realtimeConnections} live
        </span>
      )}
      {s?.postgres && <span className="sb-item sb-hide-m">Postgres {s.postgres}</span>}
      <span className="sb-item sb-hide-m" title="Signed in as">
        {admin}
      </span>
      <a className="sb-item sb-product" href="#about" title="About this product, updates">
        {s?.product.name ?? 'HSE - BEnd'}
        {s?.product.version ? ` ${s.product.version}${RELEASE_STAGE ? ` ${RELEASE_STAGE}` : ''}` : ''}
      </a>
    </footer>
  );
}
