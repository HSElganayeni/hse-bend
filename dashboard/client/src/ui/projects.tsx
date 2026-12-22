// Projects and environments (docs/TECHNICAL.md): the switcher behind the logo, "New project",
// and the list in Settings → All projects.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { ENV_EVENT, api, currentEnvRef, switchEnv } from '../api';
import { confirm, toast } from './feedback';
import { okToLeave } from './unsaved';
import { CopyField, ErrorBox, Field, Modal, initials, plural, prettySize } from './kit';
import { IconChevronDown, IconPlus, IconSettings, IconTrash } from './icons';

export type Kind = 'production' | 'staging' | 'dev';
export interface Environment {
  id: string;
  kind: Kind;
  ref: string;
  db_name: string;
  is_default: boolean;
  status: 'creating' | 'ready' | 'failed' | 'archived';
  status_detail: string | null;
  archived_at?: string | null;
  delete_at?: string | null;
  keys_reset_at?: string | null;
  has_import_report?: boolean;
  /** an import from Supabase that didn't finish: delete it and import again */
  half_imported?: boolean;
  apiUrl: string;
}
export interface Project {
  id: string;
  ref: string;
  name: string;
  environments: Environment[];
}

const KIND_LABEL: Record<Kind, string> = { production: 'Production', staging: 'Staging', dev: 'Dev' };
/** The environment's name in its colour (dev blue, staging amber, production red). */
export const EnvChip = ({ kind, title }: { kind: Kind; title?: string }) => (
  <span className={`env-chip ${kind}`} title={title}>
    {KIND_LABEL[kind]}
  </span>
);

/** The environment the dashboard is working in (the first project's production when none picked). */
export function selectedEnv(projects: Project[]): { project: Project; env: Environment } | null {
  const ref = currentEnvRef();
  for (const p of projects) for (const e of p.environments) if (ref ? e.ref === ref : e.is_default) return { project: p, env: e };
  return null;
}

/** Without archived environments (and projects with nothing left), unless `withArchived`. */
const active = (list: Project[]) =>
  list.map((p) => ({ ...p, environments: p.environments.filter((e) => e.status !== 'archived') })).filter((p) => p.environments.length);

// One list of projects for the whole dashboard: fetched once, shared by every component,
// fetched again after a change (one request at a time).
let cache: Project[] | null = null;
let inflight: Promise<void> | null = null;
let again = false;
const subscribers = new Set<() => void>();
function refresh(): Promise<void> {
  if (inflight) {
    again = true;
    return inflight;
  }
  inflight = api
    .get<{ projects: Project[] }>('/api/projects')
    .then((d) => void (cache = d.projects))
    .catch((e: { status?: number }) => {
      if (e.status !== 401) cache = cache ?? []; // signed out: nothing kept, loaded again after sign-in
    })
    .finally(() => {
      inflight = null;
      subscribers.forEach((f) => f());
      if (again) {
        again = false;
        void refresh();
      }
    });
  return inflight;
}
const subscribe = (f: () => void) => {
  subscribers.add(f);
  return () => void subscribers.delete(f);
};
/** Load the list if nothing has it yet (first use, or after signing in). */
export const ensureProjects = () => {
  if (cache === null && !inflight) void refresh();
};
/** After creating, renaming, archiving… : every list on screen updates. */
const changed = () => void refresh();
/** The top bar's Refresh: load the project list again. */
export const reloadProjects = changed;

/** Is the dashboard working in a production environment? (for "are you sure?" texts) */
export const inProduction = () => !!cache && selectedEnv(cache)?.env.kind === 'production';
/** One line added to risky confirmations when working on live data. */
export const productionNote = () => (inProduction() ? ' You are in PRODUCTION: apps use this data right now.' : '');

const onEnv = (f: () => void) => {
  window.addEventListener(ENV_EVENT, f);
  return () => window.removeEventListener(ENV_EVENT, f);
};
/** The picked environment ref; the screen updates when it is switched. */
export const useEnvRef = () => useSyncExternalStore(onEnv, currentEnvRef);

export function useProjects(withArchived = false): [Project[] | null, () => void] {
  const all = useSyncExternalStore(subscribe, () => cache);
  useEnvRef(); // selectedEnv() reads the picked environment: show the new one after a switch
  useEffect(ensureProjects, []); // the first one on screen loads it; the rest share that
  const list = useMemo(() => all && (withArchived ? all : active(all)), [all, withArchived]);
  return [list, changed];
}

/** Every project with its environments: tap one to switch to it. */
function ProjectList({ projects, onClose, onCreate }: { projects: Project[]; onClose: () => void; onCreate: () => void }) {
  const sel = selectedEnv(projects);
  return (
    <>
      {projects.map((p) => (
        <div key={p.id} className="project-menu-group">
          <div className="project-menu-name" dir="auto">
            {p.name} <span className="muted mono small">{p.ref}</span>
          </div>
          {p.environments.map((e) => {
            const active = sel?.env.ref === e.ref;
            return (
              <button
                key={e.ref}
                role="menuitemradio"
                aria-checked={active}
                className={`project-menu-item ${active ? 'active' : ''}`}
                disabled={e.status !== 'ready' || active}
                onClick={async () => {
                  onClose();
                  if (await okToLeave('Switch')) switchEnv(e.is_default ? '' : e.ref);
                }}
              >
                <EnvChip kind={e.kind} />
                <span className="muted small">{e.status === 'ready' ? (active ? 'current' : '') : e.status}</span>
              </button>
            );
          })}
        </div>
      ))}
      <div className="project-menu-foot">
        <button
          className="btn small primary"
          onClick={() => {
            onClose();
            onCreate();
          }}
        >
          <IconPlus size={14} /> New project
        </button>
        <a className="btn small ghost" href="#settings/projects" onClick={onClose}>
          Manage
        </a>
      </div>
    </>
  );
}

/** Phones: the project you are in, in the header; tap it for the others. */
export function ProjectPill({ fallbackName }: { fallbackName?: string }) {
  const [projects] = useProjects();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const sel = projects ? selectedEnv(projects) : null;
  return (
    <>
      <button className="phone-bar-project" aria-label="Change project" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <span className="rail-ellipsis" dir="auto">
          {sel?.project.name ?? fallbackName ?? 'Project'}
        </span>
        {sel && <EnvChip kind={sel.env.kind} />}
        <IconChevronDown size={14} className="muted" />
      </button>
      {open && projects && createPortal(
        <Modal title="Projects" className="project-sheet" onClose={() => setOpen(false)}>
          <ProjectList projects={projects} onClose={() => setOpen(false)} onCreate={() => setCreating(true)} />
        </Modal>,
        document.body,
      )}
      {creating && createPortal(<NewProjectModal onClose={() => setCreating(false)} />, document.body)}
    </>
  );
}

// ---------------------------------------------------------------- the logo + switcher
/** The menu is drawn fixed beside (narrow menu) or under (wide menu) the logo, so a scrolling menu can't cut it off. */
function menuPlace(el: HTMLElement | null): React.CSSProperties | undefined {
  if (!el) return undefined;
  const r = el.getBoundingClientRect();
  const wide = !!el.closest('.rail.wide');
  return { position: 'fixed', margin: 0, top: r.top + (wide ? 46 : 0), left: r.left + (wide ? 0 : 44), maxHeight: `calc(100vh - ${Math.round(r.top) + 60}px)` };
}
export function ProjectSwitcher({ fallbackName }: { fallbackName?: string }) {
  const [projects] = useProjects();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', esc);
    };
  }, [open]);

  const sel = projects ? selectedEnv(projects) : null;
  const name = sel?.project.name ?? fallbackName;
  const kind = sel?.env.kind ?? 'production';
  return (
    <div className="project-switch" ref={box}>
      <button
        className="rail-logo"
        data-tip={open ? undefined : `${name ?? 'Project'} · ${KIND_LABEL[kind]} — switch project`}
        aria-label="Switch project"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        dir="auto"
      >
        <span className="rail-logo-mark">
          {initials(name)}
          {kind !== 'production' && <span className={`env-dot ${kind}`}>{kind === 'dev' ? 'D' : 'S'}</span>}
        </span>
        <span className="rail-label rail-project">
          <span className="rail-ellipsis">{name ?? 'Project'}</span>
          <EnvChip kind={kind} />
        </span>
        <IconChevronDown size={14} className="rail-label rail-caret" />
      </button>
      {open && projects && (
        <div className="popover project-menu" role="menu" style={menuPlace(box.current)}>
          <ProjectList projects={projects} onClose={() => setOpen(false)} onCreate={() => setCreating(true)} />
        </div>
      )}
      {creating && <NewProjectModal onClose={() => setCreating(false)} />}
    </div>
  );
}

// ---------------------------------------------------------------- new project
const slug = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
    .replace(/-+$/, '');

/** Export one environment to an encrypted file (docs/TECHNICAL.md, "Export and import"). */
export function ExportModal({ envRef, onClose }: { envRef: string; onClose: () => void }) {
  const [pass, setPass] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ file: string; size: number; files: number }>(`/api/environments/${envRef}/export`, { password: pass });
      // the browser downloads it itself (big files never go through memory)
      const a = document.createElement('a');
      a.href = `/api/exports/${encodeURIComponent(r.file)}`;
      a.download = r.file;
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast(`${envRef} exported (${prettySize(r.size)}, ${plural(r.files, 'file')})`);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const short = pass.length < 10;
  return (
    <Modal
      title={`Export ${envRef}`}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={go} disabled={busy || short || pass !== again}>
            {busy ? 'Exporting…' : 'Export and download'}
          </button>
        </>
      }
    >
      <p className="muted small">
        One file with everything: the database (tables, users, access rules, functions and their secrets, sign-in settings) and
        the files. It is encrypted with this password: keep both safe, the password is needed to import it and can&apos;t be
        recovered.
      </p>
      <Field label="Password" hint={short ? 'at least 10 characters' : undefined}>
        <input type="password" autoComplete="new-password" value={pass} onChange={(e) => setPass(e.target.value)} />
      </Field>
      <Field label="Password again" hint={again && again !== pass ? "doesn't match" : undefined}>
        <input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
      </Field>
      <ErrorBox error={error} />
    </Modal>
  );
}

/** A new project from an export file. */
export function ImportModal({ onClose }: { onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [name, setName] = useState('');
  const [ref, setRef] = useState('');
  const [refTouched, setRefTouched] = useState(false);
  const [pass, setPass] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shownRef = refTouched ? ref : slug(name);
  const go = async () => {
    if (!file) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/import?name=${encodeURIComponent(name)}&ref=${encodeURIComponent(shownRef)}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-HSE-Request': '1', 'Content-Type': 'application/x-hse-export', 'X-HSE-Export-Password': encodeURIComponent(pass) },
        body: file,
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; ref?: string; files?: number; links?: number; linksFailed?: { column: string }[] };
      if (!res.ok) throw new Error(data.error ?? `Import failed (${res.status})`);
      toast(`Project "${name}" imported (${plural(data.files ?? 0, 'file')}${data.links ? `, saved file links switched to this server in ${plural(data.links, 'place')}` : ''}). Its keys are new: put them in your apps.`);
      if (data.linksFailed?.length) toast(`File links in ${data.linksFailed.map((x) => x.column).join(', ')} still point to the old server: check them.`, 'bad');
      changed();
      onClose(); // the page no longer reloads: close before switching
      switchEnv(data.ref ?? shownRef);
    } catch (e) {
      setError((e as Error).message);
      changed();
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Import project"
      onClose={() => !busy && onClose()}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={go} disabled={busy || !file || !name.trim() || !shownRef || pass.length < 10}>
            {busy ? 'Importing… (a few minutes for big ones)' : 'Import'}
          </button>
        </>
      }
    >
      <p className="muted small">A new project from an export file (.hse), made on this server or another one. It gets new keys; users keep their passwords.</p>
      <p className="small" style={{ color: 'var(--warn)' }}>
        Only import files you or someone you trust made: a file runs its database code on this server with full rights.
      </p>
      <Field label="Export file">
        <input type="file" accept=".hse" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </Field>
      <Field label="Project name">
        <input dir="auto" value={name} onChange={(e) => setName(e.target.value)} placeholder="My shop" />
      </Field>
      <Field label="Address name" hint={`its API: …/p/${shownRef || '…'}`}>
        <input
          className="mono"
          value={shownRef}
          onChange={(e) => {
            setRefTouched(true);
            setRef(e.target.value.toLowerCase());
          }}
        />
      </Field>
      <Field label="The file's password">
        <input type="password" autoComplete="off" value={pass} onChange={(e) => setPass(e.target.value)} />
      </Field>
      <ErrorBox error={error} />
    </Modal>
  );
}

/** A new project copied from a Supabase project: tables, users and files. */
interface SupaCheck { schemas: string[]; tables: number; rows: number; users: number; usersWithoutEmail: number; buckets: number; files: number; fileBytes: number; functions: number; jobs: number; webhooks: number; warnings: string[] }
interface SupaJob { state: 'running' | 'done' | 'failed'; step: string; warnings: string[]; error?: string; result?: { tables: number; users: number; files: number; functions: number; webhooks: number; jobs: number }; at?: string }
/** What an import from Supabase did, and what is left to do. */
function ImportReport({ job }: { job: SupaJob }) {
  return (
    <>
      {job.state === 'done' && job.result && (
        <p>
          <b>Done:</b> {plural(job.result.tables, 'table')}, {plural(job.result.users, 'user')}, {plural(job.result.files, 'file')}, {plural(job.result.functions, 'function')}, {plural(job.result.webhooks, 'webhook')}, {plural(job.result.jobs, 'job')}. The
          project has new keys: put them in your app.
        </p>
      )}
      {job.state === 'failed' && (
        <p style={{ color: 'var(--warn)' }}>
          <b>The import failed:</b> {job.error}
          <br />
          <span className="small">Delete the new project, fix the cause and import again.</span>
        </p>
      )}
      {!!job.warnings.length && (
        <>
          <p>
            <b>To look at:</b>
          </p>
          <ul className="small">
            {job.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** The report of a finished import, kept with the project. */
export function ImportReportModal({ envRef, onClose }: { envRef: string; onClose: () => void }) {
  const [job, setJob] = useState<SupaJob | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api
      .get<SupaJob>(`/api/projects/supabase/import/${envRef}`)
      .then(setJob)
      .catch((e: Error) => setError(e.message));
  }, [envRef]);
  return (
    <Modal
      title="Import report"
      onClose={onClose}
      footer={
        <button className="btn" onClick={onClose}>
          Close
        </button>
      }
    >
      {job?.at && <p className="muted small">Imported from Supabase on {new Date(job.at).toLocaleString()}</p>}
      {job && <ImportReport job={job} />}
      {!job && !error && <p className="muted">Loading…</p>}
      <ErrorBox error={error} />
    </Modal>
  );
}

export function SupabaseImportModal({ onClose }: { onClose: () => void }) {
  const [dbUrl, setDbUrl] = useState('');
  const [projectUrl, setProjectUrl] = useState('');
  const [serviceKey, setServiceKey] = useState('');
  const [accessToken, setAccessToken] = useState('');
  const [name, setName] = useState('');
  const [ref, setRef] = useState('');
  const [refTouched, setRefTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<SupaCheck | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const [job, setJob] = useState<SupaJob | null>(null);
  const shownRef = refTouched ? ref : slug(name);
  const source = { dbUrl, projectUrl, serviceKey, accessToken };
  const working = busy || job?.state === 'running' || (!!running && !job);

  // Progress: asked for until the job is over (the import goes on if this window is closed).
  useEffect(() => {
    if (!running) return;
    let timer: ReturnType<typeof setTimeout>;
    let stop = false;
    const ask = async () => {
      try {
        const j = await api.get<SupaJob>(`/api/projects/supabase/import/${running}`);
        if (stop) return;
        setJob(j);
        if (j.state !== 'running') return changed();
      } catch (e) {
        if (!stop) setError((e as Error).message);
      }
      if (!stop) timer = setTimeout(ask, 2000);
    };
    void ask();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [running]);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  const check = () => act(async () => setFound(await api.post<SupaCheck>('/api/projects/supabase/check', source)));
  const start = () =>
    act(async () => {
      await api.post('/api/projects/supabase/import', { ...source, name, ref: shownRef });
      setRunning(shownRef);
      setDbUrl('');
      setServiceKey('');
      setAccessToken('');
    });
  const edit = (set: (v: string) => void) => (e: React.ChangeEvent<HTMLInputElement>) => {
    set(e.target.value);
    setFound(null);
  };

  return (
    <Modal
      title="Import from Supabase"
      onClose={() => !busy && onClose()}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            {running ? 'Close' : 'Cancel'}
          </button>
          {job?.state === 'done' && (
            <button
              className="btn primary"
              onClick={() => {
                onClose();
                switchEnv(running!);
              }}
            >
              Open the project
            </button>
          )}
          {!running && !found && (
            <button className="btn primary" onClick={check} disabled={busy || !dbUrl.trim()}>
              {busy ? 'Checking…' : 'Check'}
            </button>
          )}
          {!running && found && (
            <button className="btn primary" onClick={start} disabled={busy || !name.trim() || !shownRef}>
              {busy ? 'Starting…' : 'Import'}
            </button>
          )}
        </>
      }
    >
      {!running && (
        <>
          <p className="muted small">
            Copies a Supabase project into a new project here: tables and data, access rules, users (same passwords), files, webhooks
            and scheduled jobs. With an access token, also Edge Functions and sign-in settings.
            Your Supabase project is only read, never changed.
          </p>
          <p className="small" style={{ color: 'var(--warn)' }}>
            Only import a project you trust: its database code runs on this server.
          </p>
          <Field label="Database address" hint="Supabase → Connect → Session pooler. Put your database password in it.">
            <input type="password" autoComplete="off" className="mono" value={dbUrl} onChange={edit(setDbUrl)} placeholder="postgresql://postgres.abcd:password@…pooler.supabase.com:5432/postgres" />
          </Field>
          <Field label="Project URL (for files)" hint="Supabase → Project Settings → Data API">
            <input className="mono" value={projectUrl} onChange={edit(setProjectUrl)} placeholder="https://abcd.supabase.co" />
          </Field>
          <Field label="Service key (for files)" hint="Supabase → Project Settings → API keys: the secret / service_role key. Not saved.">
            <input type="password" autoComplete="off" className="mono" value={serviceKey} onChange={edit(setServiceKey)} />
          </Field>
          <Field label="Access token (for Edge Functions and sign-in settings)" hint="Supabase → Account → Access Tokens: make one that can only read. Not saved. Needs the project URL above.">
            <input type="password" autoComplete="off" className="mono" value={accessToken} onChange={edit(setAccessToken)} placeholder="sbp_…" />
          </Field>
          {found && (
            <>
              <p>
                <b>Found:</b> {plural(found.tables, 'table')}{found.rows > 0 && ` (about ${plural(found.rows, 'row')})`}, {plural(found.users, 'user')},{' '}
                {plural(found.files, 'file')} in {plural(found.buckets, 'bucket')} ({prettySize(found.fileBytes)}),{' '}
                {accessToken && `${plural(found.functions, 'Edge Function')}, `}{plural(found.webhooks, 'webhook')}, {plural(found.jobs, 'scheduled job')}
              </p>
              {found.warnings.map((w) => (
                <p className="small" style={{ color: 'var(--warn)' }} key={w}>
                  {w}
                </p>
              ))}
              <Field label="New project name">
                <input dir="auto" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="My shop" />
              </Field>
              <Field label="Address name" hint={`its API: …/p/${shownRef || '…'}`}>
                <input
                  className="mono"
                  value={shownRef}
                  maxLength={30}
                  onChange={(e) => {
                    setRefTouched(true);
                    setRef(e.target.value.toLowerCase());
                  }}
                />
              </Field>
            </>
          )}
        </>
      )}
      {running && (
        <div role="status">
          {(!job || job.state === 'running') && (
            <p>
              <b>Importing…</b> {job?.step}
              <br />
              <span className="muted small">You can close this window: the import goes on. Its report stays in All projects → Import report.</span>
            </p>
          )}
          {job && <ImportReport job={job} />}
        </div>
      )}
      <ErrorBox error={error} />
    </Modal>
  );
}

export function NewProjectModal({ onClose }: { onClose: () => void }) {
  const [name, setName] = useState('');
  const [ref, setRef] = useState('');
  const [refTouched, setRefTouched] = useState(false);
  const [dev, setDev] = useState(true);
  const [staging, setStaging] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shownRef = refTouched ? ref : slug(name);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const environments = [...(dev ? ['dev'] : []), ...(staging ? ['staging'] : [])];
      const r = await api.post<{ ref: string }>('/api/projects', { name, ref: shownRef, environments });
      toast(`Project "${name}" is ready`);
      changed();
      onClose(); // the page no longer reloads: close before switching
      switchEnv(r.ref);
    } catch (e) {
      setError((e as Error).message);
      changed();
      setBusy(false);
    }
  };
  return (
    <Modal
      title="New project"
      onClose={() => !busy && onClose()}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={create} disabled={busy || !name.trim() || !shownRef}>
            {busy ? 'Creating… (up to a minute)' : 'Create project'}
          </button>
        </>
      }
    >
      <p className="muted small">
        A project has its own database, users, files, functions and keys, on this same server. Its production environment is always
        created; dev and staging are separate copies to try things safely.
      </p>
      <Field label="Name">
        <input autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="My shop" dir="auto" />
      </Field>
      <Field label="Address name" hint="Part of the API address: lowercase letters, digits and dashes.">
        <input
          className="mono"
          value={shownRef}
          maxLength={30}
          onChange={(e) => {
            setRefTouched(true);
            setRef(e.target.value.toLowerCase());
          }}
          placeholder="my-shop"
        />
      </Field>
      <Field label="Environments">
        <label className="check">
          <input type="checkbox" checked disabled /> Production
        </label>
        <label className="check">
          <input type="checkbox" checked={dev} onChange={(e) => setDev(e.target.checked)} /> Dev
        </label>
        <label className="check">
          <input type="checkbox" checked={staging} onChange={(e) => setStaging(e.target.checked)} /> Staging
        </label>
      </Field>
      <ErrorBox error={error} />
    </Modal>
  );
}

// When an archived environment (or project) deletes itself.
export function DeleteSchedule(props: { at: string | null | undefined; onChange: (days: number | null) => void; disabled?: boolean }) {
  const date = props.at ? new Date(props.at) : null;
  return (
    <label className="small muted proj-schedule">
      Delete by itself:{' '}
      <select
        value=""
        disabled={props.disabled}
        onChange={(e) => e.target.value && props.onChange(e.target.value === 'never' ? null : Number(e.target.value))}
        aria-label="Delete by itself"
      >
        <option value="">{date ? `on ${date.toLocaleDateString(undefined, { dateStyle: 'medium' })}` : 'never'}</option>
        {date && <option value="never">never</option>}
        {[7, 30, 90].map((d) => (
          <option key={d} value={d}>
            in {d} days
          </option>
        ))}
      </select>
    </label>
  );
}

// ---------------------------------------------------------------- Settings → All projects
/** Project and environment actions (archive, restore, delete, new keys…), shared by the
 * projects list and Project settings: each asks first where it matters. */
export function useProjectActions() {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async (key: string, fn: () => Promise<unknown>, done: string): Promise<boolean> => {
    setBusy(key);
    setError(null);
    try {
      await fn();
      toast(done);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(null);
      changed();
    }
  };

  /** The environment we are in is gone: back to the first project, with a fresh list. */
  const leave = (page: string) => {
    switchEnv('', page);
    changed();
  };

  const archive = async (ref: string, whole: boolean, label: string) => {
    if (
      !(await confirm(`Archive ${label}?`, {
        detail: `${whole ? 'All its environments are' : 'It is'} kept (database, files, functions) but switched off: apps get no answer and jobs don't run. You can restore it any time, delete it, or have it deleted by itself after some days.`,
        confirmLabel: 'Archive',
      }))
    )
      return;
    const sel = cache && selectedEnv(cache);
    const here = whole ? sel?.project.ref === ref : sel?.env.ref === ref;
    const ok = await run(`archive:${ref}`, () => api.post(`/api/${whole ? 'projects' : 'environments'}/${ref}/archive`), `${label} archived`);
    if (ok && here) leave('#overview');
  };
  const resetKeys = async (ref: string) => {
    if (
      !(await confirm(`New keys for ${ref}?`, {
        detail:
          'Its anon and service keys change. Apps and servers using the old keys stop working within a minute until you put the new keys in (Settings → Connect your app / Secret key). Signed-in users stay signed in. Use this when a key may have leaked.',
        confirmLabel: 'Make new keys',
        typeToConfirm: ref,
      }))
    )
      return;
    await run(`keys:${ref}`, () => api.post(`/api/environments/${ref}/reset-keys`, { confirm: ref }), `${ref} has new keys`);
  };
  const schedule = (ref: string, whole: boolean, label: string, days: number | null) =>
    run(
      `schedule:${ref}`,
      () => api.put(`/api/${whole ? 'projects' : 'environments'}/${ref}/schedule`, { deleteAfterDays: days }),
      days === null ? `${label} won't be deleted by itself` : `${label} will be deleted in ${days} days (a last backup is kept)`,
    );
  const restore = (ref: string, whole: boolean, label: string) =>
    run(`restore:${ref}`, () => api.post(`/api/${whole ? 'projects' : 'environments'}/${ref}/restore`), `${label} is back`);
  const remove = async (ref: string, whole: boolean, label: string) => {
    if (
      !(await confirm(`Delete ${label} for good?`, {
        detail: `Its database, users, files and functions are removed. A last backup of the database is kept on the server (docs/TECHNICAL.md, "Archive and delete"); files are not in it.`,
        typeToConfirm: ref,
        confirmLabel: 'Delete',
      }))
    )
      return;
    await run(`delete:${ref}`, () => api.del(`/api/${whole ? 'projects' : 'environments'}/${ref}`, { confirm: ref }), `${label} deleted`);
  };

  /** The whole project in one step, also while it is in use. */
  const removeProject = async (p: Project): Promise<boolean> => {
    const here = !!cache && selectedEnv(cache)?.project.ref === p.ref;
    if (
      !(await confirm(`Delete ${p.name} for good?`, {
        detail: `All of it is removed: ${p.environments.map((e) => KIND_LABEL[e.kind].toLowerCase()).join(', ')}, with their databases, users, files and functions. Apps using it stop working at once. Only a last backup of each database stays on the server; files are not in it (Export keeps everything).`,
        typeToConfirm: p.ref,
        confirmLabel: 'Delete project',
      }))
    )
      return false;
    const ok = await run(`delete:${p.ref}`, () => api.del(`/api/projects/${p.ref}`, { confirm: p.ref, active: true }), `${p.name} deleted`);
    if (ok && here) leave('#settings/projects');
    return ok;
  };

  return { busy, error, run, archive, resetKeys, schedule, restore, remove, removeProject };
}
export type ProjectActions = ReturnType<typeof useProjectActions>;

/** A project's environments: address, state, and "Switch to it" (plus Retry / Restore, and
 * Delete for archived or failed ones when `withDelete`). Then "Add dev / staging". */
export function EnvTable({ project: p, actions: a, withDelete = false, switchPage }: { project: Project; actions: ProjectActions; withDelete?: boolean; switchPage?: string }) {
  const { busy, run, schedule, restore, remove } = a;
  const here = currentEnvRef();
  const allArchived = p.environments.every((e) => e.status === 'archived');
  const missing = (['dev', 'staging', 'production'] as Kind[]).filter((k) => !p.environments.some((e) => e.kind === k));
  const del = (e: Environment, ghost = false) =>
    withDelete && (
      <button className={`btn small ${ghost ? 'ghost' : 'danger'}`} disabled={!!busy} onClick={() => remove(e.ref, false, e.ref)}>
        Delete…
      </button>
    );
  return (
    <>
      <table className="grid fit">
        <colgroup>
          <col style={{ width: 120 }} />
          <col />
          <col style={{ width: 220 }} />
        </colgroup>
        <tbody>
          {p.environments.map((e) => (
            <tr key={e.ref}>
              <td>
                <EnvChip kind={e.kind} />
              </td>
              <td>
                {e.status === 'ready' ? (
                  <CopyField value={e.apiUrl} />
                ) : e.status === 'archived' ? (
                  <div className="muted small proj-archived">
                    Archived{e.archived_at ? ` ${new Date(e.archived_at).toLocaleDateString()}` : ''}: kept, but its API is off and its jobs
                    don&apos;t run.
                    {!allArchived && (
                      <div>
                        <DeleteSchedule at={e.delete_at} disabled={!!busy} onChange={(d) => schedule(e.ref, false, e.ref, d)} />
                      </div>
                    )}
                  </div>
                ) : (
                  <span className="small" style={{ color: e.status === 'failed' ? 'var(--bad)' : 'var(--muted)' }}>
                    {e.status === 'failed' ? 'Setup failed: ' : 'Being set up: '}
                    {e.status_detail}
                  </span>
                )}
              </td>
              <td className="row-actions" style={{ justifyContent: 'flex-end' }}>
                {e.status === 'ready' &&
                  ((e.is_default ? here === '' : e.ref === here) ? (
                    <span className="muted small">you are here</span>
                  ) : (
                    <button className="btn small ghost" onClick={() => switchEnv(e.is_default ? '' : e.ref, switchPage)}>
                      Switch to it
                    </button>
                  ))}
                {e.status === 'failed' && (
                  <>
                    {!e.half_imported && (
                      <button className="btn small" disabled={!!busy} onClick={() => run(e.ref, () => api.post(`/api/environments/${e.ref}/retry`), `${e.ref} is ready`)}>
                        {busy === e.ref ? 'Retrying…' : 'Retry'}
                      </button>
                    )}
                    {del(e, true)}
                  </>
                )}
                {e.status === 'archived' && !allArchived && (
                  <>
                    <button className="btn small" disabled={!!busy} onClick={() => restore(e.ref, false, e.ref)}>
                      {busy === `restore:${e.ref}` ? 'Restoring…' : 'Restore'}
                    </button>
                    {del(e)}
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {missing.length > 0 && !allArchived && (
        <div className="row-actions" style={{ marginTop: 10 }}>
          {missing.map((k) => (
            <button
              key={k}
              className="btn small"
              disabled={!!busy}
              onClick={() => run(`${p.ref}:${k}`, () => api.post(`/api/projects/${p.ref}/environments`, { kind: k }), `${KIND_LABEL[k]} added to ${p.name}`)}
            >
              <IconPlus size={13} /> {busy === `${p.ref}:${k}` ? 'Adding… (up to a minute)' : `Add ${KIND_LABEL[k].toLowerCase()}`}
            </button>
          ))}
        </div>
      )}
    </>
  );
}


export function ProjectsPanel() {
  const [projects] = useProjects(true);
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [supabase, setSupabase] = useState(false);
  const [report, setReport] = useState<string | null>(null);
  const actions = useProjectActions();
  const { busy, error, schedule, restore, removeProject } = actions;
  return (
    <>
      <section className="panel">
        <div className="proj-head">
          <p className="muted small" style={{ margin: 0 }}>
            One server, several projects. Each environment has its own database, users, files, functions and keys. Rename, export,
            new keys and archive are in each project&apos;s <b>Settings</b>.
          </p>
          <div className="row-actions">
            <button className="btn small" onClick={() => setImporting(true)}>
              Import project…
            </button>
            <button className="btn small" onClick={() => setSupabase(true)}>
              Import from Supabase…
            </button>
            <button className="btn primary small" onClick={() => setCreating(true)}>
              <IconPlus size={14} /> New project
            </button>
          </div>
        </div>
      </section>
      <ErrorBox error={error} />
      {projects?.map((p) => {
        const isFirst = p.environments.some((e) => e.is_default);
        const allArchived = p.environments.every((e) => e.status === 'archived');
        return (
          <section className="panel" key={p.id}>
            <div className="proj-head">
              <h3 dir="auto" style={{ margin: 0 }}>
                {p.name} <span className="muted small mono">· {p.ref}</span>
                {allArchived && <span className="muted small"> · archived</span>}
              </h3>
              <div className="row-actions">
                {p.environments
                  .filter((e) => e.has_import_report)
                  .map((e) => (
                    <button key={e.ref} className="btn small" onClick={() => setReport(e.ref)}>
                      Import report
                    </button>
                  ))}
                {allArchived && !isFirst ? (
                  <>
                    <DeleteSchedule
                      at={p.environments.map((e) => e.delete_at).find(Boolean)}
                      disabled={!!busy}
                      onChange={(d) => schedule(p.ref, true, p.name, d)}
                    />
                    <button className="btn small" disabled={!!busy} onClick={() => restore(p.ref, true, p.name)}>
                      {busy === `restore:${p.ref}` ? 'Restoring… (up to a minute each)' : 'Restore project'}
                    </button>
                  </>
                ) : (
                  <a className="btn small" href={`#project/${encodeURIComponent(p.ref)}`}>
                    <IconSettings size={14} /> Settings
                  </a>
                )}
                {!isFirst && (
                  <button className="btn small danger" disabled={!!busy} onClick={() => removeProject(p)}>
                    <IconTrash size={14} /> {busy === `delete:${p.ref}` ? 'Deleting…' : 'Delete project…'}
                  </button>
                )}
              </div>
            </div>
            <EnvTable project={p} actions={actions} withDelete />
          </section>
        );
      })}
      {creating && <NewProjectModal onClose={() => setCreating(false)} />}
      {importing && <ImportModal onClose={() => setImporting(false)} />}
      {supabase && <SupabaseImportModal onClose={() => setSupabase(false)} />}
      {report && <ImportReportModal envRef={report} onClose={() => setReport(null)} />}
    </>
  );
}

// ---------------------------------------------------------------- Overview: one card per project
interface EnvStats {
  users: number;
  tables: number;
  files: number;
  db_size: number;
}
export function ProjectsRow({ projects }: { projects: Project[] | null }) {
  const [stats, setStats] = useState<Record<string, EnvStats>>({});
  const [creating, setCreating] = useState(false);
  useEffect(() => {
    if (!projects) return;
    api
      .get<{ stats: Record<string, EnvStats> }>('/api/projects/stats')
      .then((r) => setStats(r.stats))
      .catch(() => undefined);
  }, [projects]);
  if (!projects) return null;
  const sel = selectedEnv(projects);
  return (
    <div className="ov-projects" role="list" aria-label="Projects">
      {projects.map((p) => {
        const here = sel?.project.id === p.id;
        // numbers of the environment in use when this is the current project, else of its production
        const shown = (here ? sel?.env : undefined) ?? p.environments.find((e) => e.kind === 'production') ?? p.environments[0];
        const st = shown ? stats[shown.ref] : undefined;
        return (
          <div key={p.id} role="listitem" className={`ov-project ${here ? 'current' : ''}`}>
            <div className="ov-project-head">
              <span className="ov-project-logo" dir="auto">
                {initials(p.name)}
              </span>
              <div style={{ minWidth: 0 }}>
                <div className="ov-project-name" dir="auto">
                  {p.name}
                </div>
                <div className="muted small mono">{p.ref}</div>
              </div>
            </div>
            <div className="ov-project-stats muted small">
              {st ? `${plural(st.users, 'user')} · ${plural(st.tables, 'table')} · ${plural(st.files, 'file')} · ${prettySize(st.db_size)}` : ' '}
              {st && shown && shown.kind !== 'production' && <span> · in {KIND_LABEL[shown.kind].toLowerCase()}</span>}
            </div>
            <div className="ov-project-envs">
              {p.environments.map((e) => {
                const active = sel?.env.ref === e.ref;
                return (
                  <button
                    key={e.ref}
                    className={`ov-env ${e.kind} ${active ? 'active' : ''}`}
                    disabled={e.status !== 'ready' || active}
                    aria-pressed={active}
                    title={e.status === 'ready' ? (active ? 'You are working here' : `Switch to ${p.name} · ${KIND_LABEL[e.kind]}`) : (e.status_detail ?? e.status)}
                    onClick={() => switchEnv(e.is_default ? '' : e.ref)}
                  >
                    {KIND_LABEL[e.kind]}
                    {e.status !== 'ready' && <span className="muted"> · {e.status}</span>}
                  </button>
                );
              })}
            </div>
          </div>
        );
      })}
      <button className="ov-project add" onClick={() => setCreating(true)}>
        <IconPlus size={16} /> New project
      </button>
      {creating && <NewProjectModal onClose={() => setCreating(false)} />}
    </div>
  );
}

export { KIND_LABEL };
