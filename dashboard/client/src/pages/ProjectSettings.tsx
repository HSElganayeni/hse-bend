// Project settings: everything about one project in one place — name, environments, backup &
// export, and the risky actions together at the bottom (Danger zone). #project/<ref>, or the
// project you are in.
import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../api';
import { Empty, ErrorBox, Field, Skeleton } from '../ui/kit';
import { hashParts } from '../ui/palette';
import { IconDownload, IconKey, IconArchive, IconTrash, IconWarning } from '../ui/icons';
import { EnvTable, ExportModal, ImportModal, ImportReportModal, KIND_LABEL, selectedEnv, useProjectActions, useProjects } from '../ui/projects';
import { BackLink } from '../ui/back';

const refFromHash = () => hashParts()[1] ?? '';

function DangerRow({ title, detail, children }: { title: string; detail: ReactNode; children: ReactNode }) {
  return (
    <div className="danger-row">
      <div>
        <b>{title}</b>
        <div className="muted small">{detail}</div>
      </div>
      {children}
    </div>
  );
}

export function ProjectSettings() {
  const [projects] = useProjects(true);
  const actions = useProjectActions();
  const { busy, error, run, archive, resetKeys, remove, removeProject } = actions;
  const [name, setName] = useState('');
  const [exporting, setExporting] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [report, setReport] = useState<string | null>(null);
  const [ref, setRef] = useState(refFromHash);
  useEffect(() => {
    const on = () => setRef(refFromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const p = projects && (ref ? projects.find((x) => x.ref === ref) : selectedEnv(projects)?.project);
  useEffect(() => {
    if (p) setName(p.name);
  }, [p?.id, p?.name]);

  if (!projects) return <div className="page"><Skeleton lines={8} /></div>;
  if (!p) return <div className="page"><Empty title="Project not found">Pick one with the switcher at the top left.</Empty></div>;

  const isFirst = p.environments.some((e) => e.is_default);
  const ready = p.environments.filter((e) => e.status === 'ready');
  const allArchived = p.environments.every((e) => e.status === 'archived');
  const rename = () =>
    run('rename', () => api.patch(`/api/projects/${p.ref}`, { name: name.trim() }), `Renamed to "${name.trim()}"`);

  return (
    <div className="page project-settings">
      <div className="page-head">
        <div>
          <BackLink />
          <h1 dir="auto">{p.name}</h1>
          <p className="muted">
            Project settings · <span className="mono">{p.ref}</span>
          </p>
        </div>
      </div>
      <ErrorBox error={error} />

      <section className="panel">
        <h3>General</h3>
        <div className="form-grid">
          <Field label="Project name" hint="Shown in this dashboard only">
            <input dir="auto" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
          </Field>
          <Field label="Address name" hint="Part of the API address; can't change (apps use it)">
            <input className="mono" value={p.ref} readOnly />
          </Field>
        </div>
        <div className="row-actions">
          <button className="btn primary small" disabled={!!busy || !name.trim() || name.trim() === p.name} onClick={rename}>
            Save
          </button>
        </div>
      </section>

      <section className="panel">
        <h3>Environments</h3>
        <p className="muted small">
          Each has its own database, users, files, functions and keys. Build in dev, check in staging, then move the changes on
          (Changes page).
        </p>
        <EnvTable project={p} actions={actions} switchPage={`#project/${encodeURIComponent(p.ref)}`} />
      </section>

      <section className="panel">
        <h3>Backup &amp; export</h3>
        {p.environments
          .filter((e) => e.has_import_report)
          .map((e) => (
            <p className="muted small" key={e.ref}>
              This project was imported from Supabase.{' '}
              <button className="link-btn" onClick={() => setReport(e.ref)}>
                Import report
              </button>
            </p>
          ))}
        {isFirst ? (
          <p className="muted small">
            This is the first project: it is the install itself (it also holds the dashboard&apos;s admins). It is in the daily server
            backup; to move it, use <span className="mono">scripts/backup.sh</span> and <span className="mono">restore.sh</span> (docs/INSTALL.md).
          </p>
        ) : (
          <>
            <p className="muted small">
              One encrypted file with everything in an environment: database, users, files, functions and their secrets. Import it
              here or on another server as a new project.
            </p>
            <div className="row-actions">
              {ready.map((e) => (
                <button key={e.ref} className="btn small" onClick={() => setExporting(e.ref)}>
                  <IconDownload size={14} /> Export {KIND_LABEL[e.kind].toLowerCase()}…
                </button>
              ))}
            </div>
          </>
        )}
        <p className="muted small" style={{ marginTop: 12, marginBottom: 0 }}>
          Have an export file?{' '}
          <button className="link-btn" onClick={() => setImporting(true)}>
            Import it as a new project
          </button>
        </p>
      </section>

      <section className="panel danger-zone">
        <h3 className="with-ico">
          <IconWarning size={16} /> Danger zone
        </h3>
        {allArchived && (
          <p className="muted small">
            This project is archived. Restore it in <a href="#settings/projects">API &amp; Settings → All projects</a>.
          </p>
        )}
        {isFirst && (
          <p className="muted small">
            The first project can&apos;t be archived, deleted or get new keys here: it is the install itself, with the dashboard&apos;s
            admins in it. To remove it, remove the whole install from the server.
          </p>
        )}
        {(!isFirst || ready.length > 1 || p.environments.some((e) => e.status !== 'ready')) && (
          <div className="danger-list">
            {ready
              .filter((e) => !e.is_default)
              .map((e) => (
                <DangerRow
                  key={`keys-${e.ref}`}
                  title={`New keys for ${KIND_LABEL[e.kind].toLowerCase()}`}
                  detail={`Apps using the old keys stop working until you put the new ones in. Use it when a key may have leaked.${e.keys_reset_at ? ` Last time: ${new Date(e.keys_reset_at).toLocaleDateString()}.` : ''}`}
                >
                  <button className="btn small danger" disabled={!!busy} onClick={() => resetKeys(e.ref)}>
                    <IconKey size={14} /> New keys…
                  </button>
                </DangerRow>
              ))}
            {ready
              .filter((e) => !e.is_default && e.kind !== 'production')
              .map((e) => (
                <DangerRow key={`arch-${e.ref}`} title={`Archive ${KIND_LABEL[e.kind].toLowerCase()}`} detail="Kept but switched off. Restore it any time, or delete it later.">
                  <button className="btn small danger" disabled={!!busy} onClick={() => archive(e.ref, false, e.ref)}>
                    <IconArchive size={14} /> Archive…
                  </button>
                </DangerRow>
              ))}
            {!isFirst && !allArchived && (
              <DangerRow
                title="Archive the whole project"
                detail="All environments are kept but switched off: apps get no answer. Restore it any time from API & Settings → All projects."
              >
                <button className="btn small danger" disabled={!!busy} onClick={() => archive(p.ref, true, p.name)}>
                  <IconArchive size={14} /> Archive project…
                </button>
              </DangerRow>
            )}
            {p.environments
              .filter((e) => !allArchived && (e.status === 'archived' || e.status === 'failed'))
              .map((e) => (
                <DangerRow
                  key={`del-${e.ref}`}
                  title={`Delete ${KIND_LABEL[e.kind].toLowerCase()} for good`}
                  detail="Its database, users, files and functions are removed (a last database backup is kept)."
                >
                  <button className="btn small danger" disabled={!!busy} onClick={() => remove(e.ref, false, e.ref)}>
                    Delete…
                  </button>
                </DangerRow>
              ))}
            {!isFirst && (
              <DangerRow
                title="Delete the whole project"
                detail="Every environment with its database, users, files and functions is removed for good. Only a last backup of each database is kept."
              >
                <button
                  className="btn small danger"
                  disabled={!!busy}
                  onClick={async () => {
                    if (await removeProject(p)) window.location.hash = '#settings/projects';
                  }}
                >
                  <IconTrash size={14} /> {busy === `delete:${p.ref}` ? 'Deleting…' : 'Delete project…'}
                </button>
              </DangerRow>
            )}
          </div>
        )}
      </section>
      {exporting && <ExportModal envRef={exporting} onClose={() => setExporting(null)} />}
      {report && <ImportReportModal envRef={report} onClose={() => setReport(null)} />}
      {importing && <ImportModal onClose={() => setImporting(false)} />}
    </div>
  );
}
