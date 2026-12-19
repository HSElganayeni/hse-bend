// Changes: move database changes and function code dev → staging → production (docs/TECHNICAL.md).
import { Fragment, useCallback, useEffect, useState } from 'react';
import { api, enc, envQuery, switchEnv } from '../api';
import { confirm, promptText, toast } from '../ui/feedback';
import { Empty, ErrorBox, Modal, Skeleton, prettySize } from '../ui/kit';
import { IconChevronDown, IconChevronRight, IconDownload, IconWarning } from '../ui/icons';
import { EnvChip, KIND_LABEL, type Kind } from '../ui/projects';
import { BackLink } from '../ui/back';

interface EnvState {
  origin: 'local' | 'promoted' | 'copied';
  from_env: string | null;
  by_admin: string | null;
  applied_at: string;
  ignored_at: string | null;
}
interface Change {
  version: string;
  name: string | null;
  statements: string[];
  created_at: string;
  in: Record<string, EnvState>;
}
interface Data {
  project: { ref: string; name: string };
  current: string;
  envs: { ref: string; kind: Kind; next: string | null; isDefault: boolean }[];
  changes: Change[];
  functions: { name: string; in: Record<string, { version: number | null; same_as: string[] }> }[];
  backups: Record<string, { file: string; size: number }[]>;
}

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const title = (c: Change) => c.name || 'Untitled change';
/** What promoting from → to would run (same rule as the server). */
const waiting = (d: Data, from: string, to: string) => d.changes.filter((c) => c.in[from] && !c.in[from].ignored_at && !c.in[to]);

export function Changes() {
  const [d, setD] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [promote, setPromote] = useState<{ from: string; to: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<Change | null>(null);

  const load = useCallback(() => api.get<Data>('/api/changes').then(setD).catch((e) => setError(e.message)), []);
  useEffect(() => {
    void load();
  }, [load]);

  if (!d) return <div className="page">{error ? <ErrorBox error={error} /> : <Skeleton lines={6} />}</div>;
  const kindOf = (ref: string) => d.envs.find((e) => e.ref === ref)?.kind ?? 'production';
  const cur = d.envs.find((e) => e.ref === d.current);

  const patch = async (c: Change, body: Record<string, unknown>, done: string) => {
    try {
      await api.patch(`/api/changes/${enc(c.version)}`, body);
      toast(done);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const promoteFn = async (name: string, from: string, to: string) => {
    if (!(await confirm(`Promote the function "${name}" to ${KIND_LABEL[kindOf(to)]}?`, { detail: `Its live code in ${from} becomes a new live version in ${to} (you can roll back there). Secrets are not copied.`, confirmLabel: 'Promote' })))
      return;
    setBusy(true);
    try {
      const r = await api.post<{ version: number; missingSecrets: string[] }>(`/api/changes/functions/${enc(name)}/promote`, { from, to });
      toast(`${name} is live in ${to} (v${r.version})`);
      if (r.missingSecrets.length) setError(`${name} uses secrets that ${to} doesn't have yet: ${r.missingSecrets.join(', ')}. Add them there (Functions → Settings & secrets).`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const direct = d.changes.filter((c) => Object.entries(c.in).some(([ref, s]) => kindOf(ref) !== 'dev' && s.origin === 'local' && !s.ignored_at));
  const fnRows = d.functions;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <BackLink />
          <h1>Changes</h1>
          <p className="muted">
            Build in dev, then move the changes on: dev → staging → production. Table structure, access rules and function code move;
            data (users, rows, files) never does.
          </p>
        </div>
      </header>
      <ErrorBox error={error} />

      {d.envs.length < 2 ? (
        <Empty title={`${d.project.name} has only production`}>
          Add a dev environment (Project settings → Environments): it starts with the same tables as production, without the data. Make
          changes there, then promote them here.
          <div style={{ marginTop: 12 }}>
            <a className="btn small" href="#project">
              Open Project settings
            </a>
          </div>
        </Empty>
      ) : (
        <>
          <section className="chg-flow" aria-label="Environments">
            {d.envs.map((e) => {
              const n = e.next ? waiting(d, e.ref, e.next).length : 0;
              const here = d.changes.filter((c) => c.in[e.ref] && !c.in[e.ref].ignored_at).length;
              return (
                <Fragment key={e.ref}>
                  <div className={`chg-env ${e.ref === d.current ? 'current' : ''}`}>
                    <EnvChip kind={e.kind} />
                    <div className="mono small">{e.ref}</div>
                    <div className="muted small">
                      {here} change{here === 1 ? '' : 's'}
                    </div>
                    {e.ref === d.current ? (
                      <span className="muted small">you are here</span>
                    ) : (
                      <button className="btn small ghost" onClick={() => switchEnv(e.isDefault ? '' : e.ref)}>
                        Switch to it
                      </button>
                    )}
                  </div>
                  {e.next && (
                    <div className="chg-arrow">
                      <button className="btn small primary" disabled={!n || busy} onClick={() => setPromote({ from: e.ref, to: e.next! })}>
                        Promote {n || ''} <IconChevronRight size={14} />
                      </button>
                      <span className="muted small">{n ? `${n} waiting` : 'up to date'}</span>
                    </div>
                  )}
                </Fragment>
              );
            })}
          </section>

          {direct.length > 0 && (
            <div className="chg-warn">
              <IconWarning size={16} />
              <span>
                {direct.length} change{direct.length > 1 ? 's were' : ' was'} made directly in{' '}
                {[...new Set(direct.flatMap((c) => Object.keys(c.in).filter((r) => kindOf(r) !== 'dev' && c.in[r].origin === 'local')))].join(', ')},
                not through promotion. Make the same change in dev too (or it will be missing there), then mark it as seen.
              </span>
            </div>
          )}

          <section className="panel">
            <h3>Database changes</h3>
            {d.changes.length === 0 ? (
              <p className="muted small">
                Nothing recorded yet. Changes to tables, columns, access rules and the like made in {d.envs[0]!.ref} (Table Editor, SQL
                editor, Access rules…) show up here.
              </p>
            ) : (
              <table className="grid fit chg-table">
                <thead>
                  <tr>
                    <th>Change</th>
                    {d.envs.map((e) => (
                      <th key={e.ref} style={{ width: 130 }}>
                        {KIND_LABEL[e.kind]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {[...d.changes].reverse().map((c) => {
                    const mine = c.in[d.current];
                    const isOpen = open === c.version;
                    const onlyHere = Object.keys(c.in).length === 1 && !!mine;
                    return (
                      <Fragment key={c.version}>
                        <tr className="chg-row" onClick={() => setOpen(isOpen ? null : c.version)}>
                          <td>
                            <span className="chg-toggle">{isOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}</span>
                            <b dir="auto">{title(c)}</b>{' '}
                            <span className="muted small">
                              · {when(c.created_at)} · {c.statements.length} statement{c.statements.length > 1 ? 's' : ''}
                            </span>
                          </td>
                          {d.envs.map((e) => {
                            const s = c.in[e.ref];
                            return (
                              <td key={e.ref} className="small">
                                {!s ? (
                                  <span className="muted">waiting</span>
                                ) : s.ignored_at ? (
                                  <span className="muted">{e.kind === 'dev' ? 'set aside' : 'seen'}</span>
                                ) : s.origin === 'local' ? (
                                  <span className={e.kind === 'dev' ? 'text-ok' : 'text-warn'}>{e.kind === 'dev' ? '● made here' : '● made here directly'}</span>
                                ) : (
                                  <span className="text-ok" title={`${s.origin === 'copied' ? 'Copied' : 'Promoted'} from ${s.from_env} ${when(s.applied_at)}${s.by_admin ? ` by ${s.by_admin}` : ''}`}>
                                    ✓ {s.origin === 'copied' ? 'copied' : 'promoted'}
                                  </span>
                                )}
                              </td>
                            );
                          })}
                        </tr>
                        {isOpen && (
                          <tr className="chg-detail">
                            <td colSpan={d.envs.length + 1}>
                              <pre className="code-output chg-sql">{c.statements.join(';\n\n').replace(/;;/g, ';')}</pre>
                              <div className="row-actions">
                                <span className="muted small mono">{c.version}</span>
                                <span className="spacer" />
                                {mine ? (
                                  <>
                                    <button
                                      className="btn small"
                                      onClick={async () => {
                                        const n = await promptText('Name this change', { placeholder: 'e.g. Add a phone column to customers', confirmLabel: 'Save' });
                                        if (n !== null) await patch(c, { name: n }, 'Name saved');
                                      }}
                                    >
                                      Name it
                                    </button>
                                    {onlyHere && mine.origin === 'local' && (
                                      <button className="btn small" onClick={() => setEditing(c)}>
                                        Edit SQL
                                      </button>
                                    )}
                                    {mine.origin === 'local' && (
                                      <button
                                        className="btn small ghost"
                                        onClick={() =>
                                          patch(
                                            c,
                                            { ignored: !mine.ignored_at },
                                            mine.ignored_at ? 'Back in the list' : cur?.kind === 'dev' ? 'Set aside: it will not be promoted' : 'Marked as seen',
                                          )
                                        }
                                      >
                                        {mine.ignored_at ? 'Put back' : cur?.kind === 'dev' ? 'Set aside (don’t promote)' : 'Mark as seen'}
                                      </button>
                                    )}
                                  </>
                                ) : (
                                  <span className="muted small">Switch to an environment that has it to name or edit it.</span>
                                )}
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>

          <section className="panel">
            <h3>Function code</h3>
            {fnRows.length === 0 ? (
              <p className="muted small">No functions yet.</p>
            ) : (
              <table className="grid fit">
                <thead>
                  <tr>
                    <th>Function</th>
                    {d.envs.map((e) => (
                      <th key={e.ref} style={{ width: 170 }}>
                        {KIND_LABEL[e.kind]}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {fnRows.map((f) => (
                    <tr key={f.name}>
                      <td className="mono">{f.name}</td>
                      {d.envs.map((e, i) => {
                        const s = f.in[e.ref];
                        const prev = i > 0 ? d.envs[i - 1]! : null;
                        const p = prev ? f.in[prev.ref] : undefined;
                        const canGet = prev && p?.version && !(s && s.same_as.includes(prev.ref));
                        return (
                          <td key={e.ref} className="small">
                            {s?.version ? <span>v{s.version}</span> : <span className="muted">{s ? 'not live' : '—'}</span>}
                            {prev && s?.version && s.same_as.includes(prev.ref) && <span className="text-ok"> ✓ same as {KIND_LABEL[prev.kind].toLowerCase()}</span>}
                            {canGet && (
                              <button className="btn small ghost chg-fn-btn" disabled={busy} onClick={() => promoteFn(f.name, prev.ref, e.ref)}>
                                ← from {KIND_LABEL[prev.kind].toLowerCase()}
                              </button>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="panel">
            <h3>Backups taken before promoting</h3>
            <p className="muted small">The last 10 per environment. To put one back: docs/TECHNICAL.md, “Moving changes”.</p>
            {d.envs.every((e) => !d.backups[e.ref]?.length) ? (
              <p className="muted small">None yet.</p>
            ) : (
              <ul className="chg-backups">
                {d.envs.flatMap((e) =>
                  (d.backups[e.ref] ?? []).slice(0, 5).map((b) => (
                    <li key={`${e.ref}/${b.file}`}>
                      <EnvChip kind={e.kind} />
                      <span className="mono small">{b.file}</span>
                      <span className="muted small">{prettySize(b.size)}</span>
                      <a className="btn small ghost" href={`/api/changes/backups/${enc(e.ref)}/${enc(b.file)}?download=1${envQuery()}`}>
                        <IconDownload size={14} /> Download
                      </a>
                    </li>
                  )),
                )}
              </ul>
            )}
          </section>
        </>
      )}

      {editing && (
        <EditSqlModal
          change={editing}
          onClose={() => setEditing(null)}
          onSave={async (sql) => {
            await api.patch(`/api/changes/${enc(editing.version)}`, { sql });
            toast('SQL saved');
            setEditing(null);
            await load();
          }}
        />
      )}
      {promote && (
        <PromoteModal
          data={d}
          from={promote.from}
          to={promote.to}
          onClose={() => setPromote(null)}
          onDone={async () => {
            setPromote(null);
            await load();
          }}
        />
      )}
    </div>
  );
}

function PromoteModal({ data, from, to, onClose, onDone }: { data: Data; from: string; to: string; onClose: () => void; onDone: () => void }) {
  const list = waiting(data, from, to);
  const toKind = data.envs.find((e) => e.ref === to)!.kind;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ applied: number; backup: string }>('/api/changes/promote', { from, to, versions: list.map((c) => c.version) });
      toast(`${r.applied} change${r.applied > 1 ? 's' : ''} promoted to ${to} (backup: ${r.backup})`);
      onDone();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal
      wide
      title={`Promote ${list.length} change${list.length > 1 ? 's' : ''} to ${KIND_LABEL[toKind]}`}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={go} disabled={busy || !list.length}>
            {busy ? 'Backing up and promoting…' : `Back up ${to}, then promote`}
          </button>
        </>
      }
    >
      <p className="muted small">
        First a full backup of <b className="mono">{to}</b> is taken. Then the SQL below runs there in one go: if any part fails, nothing
        changes. Data is not copied.
      </p>
      <ol className="chg-list">
        {list.map((c) => (
          <li key={c.version}>
            <b dir="auto">{title(c)}</b> <span className="muted small">· {when(c.created_at)}</span>
            <pre className="code-output chg-sql">{c.statements.join(';\n\n').replace(/;;/g, ';')}</pre>
          </li>
        ))}
      </ol>
      <ErrorBox error={error} />
    </Modal>
  );
}

function EditSqlModal({ change, onClose, onSave }: { change: Change; onClose: () => void; onSave: (sql: string) => Promise<void> }) {
  const [sql, setSql] = useState(change.statements.join(';\n\n').replace(/;;/g, ';'));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      wide
      title={`Edit SQL · ${title(change)}`}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            disabled={busy || !sql.trim()}
            onClick={async () => {
              setBusy(true);
              try {
                await onSave(sql);
              } catch (e) {
                setError((e as Error).message);
                setBusy(false);
              }
            }}
          >
            Save SQL
          </button>
        </>
      }
    >
      <p className="muted small">
        This is what promoting will run in the next environment. It is not run again here. Remove parts that should not go on (e.g. test
        rows); keep the structure the same as what you did here.
      </p>
      <textarea className="mono chg-edit" value={sql} spellCheck={false} onChange={(e) => setSql(e.target.value)} rows={14} />
      <ErrorBox error={error} />
    </Modal>
  );
}
