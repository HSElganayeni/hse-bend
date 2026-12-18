import { useCallback, useEffect, useMemo, useState } from 'react';
import { IconWarning } from '../ui/icons';
import { api } from '../api';
import { Badge, ErrorBox, Field, Modal } from '../ui/kit';
import { confirm, toast } from '../ui/feedback';
import { BackLink } from '../ui/back';

type Kind = 'table' | 'storage' | 'realtime';
interface Rule {
  name: string;
  command: string;
  roles: string[];
  restrictive: boolean;
  using: string | null;
  check: string | null;
  summary: string;
  risks: string[];
  bucket?: string | null;
}
interface TableInfo {
  name: string;
  rls: boolean;
  reachable: boolean;
  policies: Rule[];
}
interface Issue {
  level: 'high' | 'warn';
  object: string;
  problem: string;
  fix: string;
}
interface Data {
  tables: TableInfo[];
  storage: { buckets: { id: string; public: boolean }[]; policies: Rule[] };
  realtime: { policies: Rule[] };
  issues: Issue[];
}

const enc = encodeURIComponent;
const DO: Record<string, string> = { ALL: 'All', SELECT: 'Read', INSERT: 'Add', UPDATE: 'Change', DELETE: 'Delete' };

const TABLE_PRESETS = [
  { id: 'owner_all', title: 'Owner only', text: 'Each signed-in user reads and edits only their own rows (needs a uuid column user_id).' },
  { id: 'authenticated_read', title: 'Signed-in users can read', text: 'Any signed-in user can read all rows. No writes.' },
  { id: 'public_read', title: 'Anyone can read', text: 'Even signed-out visitors can read. Good for catalogs and menus.' },
  { id: 'require_mfa', title: 'Require 2-step verification', text: 'Users who turned on 2-step must have passed it this session.' },
  { id: 'authenticated_write', title: 'Signed-in users can read & write ⚠', text: "Anyone who signs up can change ALL rows, including other users'." },
];
const FILE_PRESETS = [
  { id: 'user_folder', title: 'Users manage their own folder', text: 'Files go in a folder named with the user id, e.g. avatars/<user-id>/photo.png.' },
  { id: 'authenticated_read', title: 'Signed-in users can read', text: 'Any signed-in user can download files in this bucket.' },
  { id: 'public_read', title: 'Anyone can read', text: 'Even signed-out visitors can download.' },
  { id: 'authenticated_write', title: 'Signed-in users can read & write ⚠', text: "Anyone who signs up can replace or delete ANY file, including other users'." },
];
const EXAMPLES: Record<Kind, { using: string; check: string }> = {
  table: { using: 'user_id = (SELECT auth.uid())', check: 'user_id = (SELECT auth.uid())' },
  storage: {
    using: "bucket_id = 'avatars' AND (storage.foldername(name))[1] = (SELECT auth.uid())::text",
    check: "bucket_id = 'avatars' AND (storage.foldername(name))[1] = (SELECT auth.uid())::text",
  },
  realtime: { using: "realtime.topic() = 'room:' || (SELECT auth.uid())::text", check: "realtime.topic() = 'room:' || (SELECT auth.uid())::text" },
};

// ---------------------------------------------------------------- one rule
function RuleRow({ r, onEdit, onDelete }: { r: Rule; onEdit: () => void; onDelete: () => void }) {
  const [sql, setSql] = useState(false);
  return (
    <li className="rule">
      <div className="rule-main">
        <Badge tone={r.restrictive ? 'warn' : 'muted'}>{r.restrictive ? 'Extra condition' : DO[r.command] ?? r.command}</Badge>
        <span>{r.summary}</span>
        <div className="rule-actions">
          <button className="btn ghost small" onClick={() => setSql(!sql)} aria-expanded={sql}>
            {sql ? 'Hide SQL' : 'SQL'}
          </button>
          <button className="btn ghost small" onClick={onEdit}>
            Edit
          </button>
          <button className="btn danger ghost small" onClick={onDelete}>
            Delete
          </button>
        </div>
      </div>
      {r.risks.map((x) => (
        <p key={x} className="rule-risk">
          <IconWarning size={14} /> {x}
        </p>
      ))}
      {sql && (
        <pre className="code-output rule-sql">
          {`"${r.name}" · ${r.command} · TO ${r.roles.join(', ')}${r.restrictive ? ' · RESTRICTIVE' : ''}\n`}
          {r.using !== null && `USING (${r.using})\n`}
          {r.check !== null && `WITH CHECK (${r.check})`}
        </pre>
      )}
    </li>
  );
}

// ---------------------------------------------------------------- add / edit
function RuleEditor(props: {
  kind: Kind;
  table: string | null;
  buckets?: string[];
  rule: Rule | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { kind, table, rule } = props;
  const presets = kind === 'table' ? TABLE_PRESETS : kind === 'storage' ? FILE_PRESETS : [];
  const [mode, setMode] = useState<'preset' | 'custom'>(rule || !presets.length ? 'custom' : 'preset');
  const [preset, setPreset] = useState(presets[0]?.id ?? '');
  const [bucket, setBucket] = useState(props.buckets?.[0] ?? '');
  const [f, setF] = useState({
    name: rule?.name ?? '',
    command: rule?.command ?? (kind === 'realtime' ? 'SELECT' : 'SELECT'),
    roles: rule?.roles ?? ['authenticated'],
    using: rule?.using ?? EXAMPLES[kind].using,
    check: rule?.check ?? EXAMPLES[kind].check,
    restrictive: rule?.restrictive ?? false,
  });
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState<string | null>(null);
  const needsUsing = f.command !== 'INSERT';
  const needsCheck = f.command === 'INSERT' || f.command === 'UPDATE' || f.command === 'ALL';

  const save = async () => {
    setError(null);
    try {
      if (mode === 'preset') {
        if (kind === 'table') await api.post(`/api/tables/${enc(table!)}/policies`, { template: preset });
        else await api.post('/api/storage/policies', { bucket, template: preset });
      } else {
        await api.post('/api/policies', {
          kind,
          table,
          replace: rule?.name,
          name: f.name,
          command: f.command,
          roles: f.roles,
          using: needsUsing ? f.using : '',
          check: needsCheck ? f.check : '',
          restrictive: f.restrictive,
        });
      }
      toast(rule ? 'Rule saved.' : 'Rule added.');
      props.onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const tryIt = async (expr: string) => {
    const r = await api.post<{ ok: boolean; error?: string }>('/api/policies/check', { kind, table, expr });
    setChecked(r.ok ? 'The condition is valid.' : r.error ?? 'Not valid');
  };

  const where = kind === 'table' ? `table "${table}"` : kind === 'storage' ? 'files' : 'private realtime channels';
  return (
    <Modal title={`${rule ? 'Edit rule' : 'Add a rule'} · ${where}`} onClose={props.onClose} wide>
      <ErrorBox error={error} />
      {presets.length > 0 && !rule && (
        <div className="tabs">
          <button className={mode === 'preset' ? 'active' : ''} onClick={() => setMode('preset')}>
            Ready-made
          </button>
          <button className={mode === 'custom' ? 'active' : ''} onClick={() => setMode('custom')}>
            Custom (SQL)
          </button>
        </div>
      )}
      {mode === 'preset' ? (
        <>
          {kind === 'storage' && (
            <Field label="Bucket">
              <select value={bucket} onChange={(e) => setBucket(e.target.value)}>
                {(props.buckets ?? []).map((b) => (
                  <option key={b}>{b}</option>
                ))}
              </select>
            </Field>
          )}
          <div className="preset-list">
            {presets.map((p) => (
              <label key={p.id} className={`preset ${preset === p.id ? 'on' : ''}`}>
                <input type="radio" name="preset" checked={preset === p.id} onChange={() => setPreset(p.id)} />
                <span>
                  <strong>{p.title}</strong>
                  <span className="muted small">{p.text}</span>
                </span>
              </label>
            ))}
          </div>
        </>
      ) : (
        <>
          <div className="form-grid">
            <Field label="Name">
              <input value={f.name} maxLength={63} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Owners manage their rows" />
            </Field>
            <Field label={kind === 'realtime' ? 'Allows' : 'Allows'}>
              <select value={f.command} onChange={(e) => setF({ ...f, command: e.target.value })}>
                {kind === 'realtime' ? (
                  <>
                    <option value="SELECT">Receive (join the channel)</option>
                    <option value="INSERT">Send</option>
                  </>
                ) : (
                  <>
                    <option value="SELECT">Read</option>
                    <option value="INSERT">Add</option>
                    <option value="UPDATE">Change</option>
                    <option value="DELETE">Delete</option>
                    <option value="ALL">All of these</option>
                  </>
                )}
              </select>
            </Field>
          </div>
          <Field label="For">
            <div className="row-actions">
              {(['authenticated', 'anon', 'public'] as const).map((r) => (
                <label key={r} className="check">
                  <input
                    type="checkbox"
                    checked={f.roles.includes(r)}
                    onChange={(e) =>
                      setF({ ...f, roles: e.target.checked ? [...f.roles, r] : f.roles.filter((x) => x !== r) })
                    }
                  />
                  {r === 'authenticated' ? 'Signed-in users' : r === 'anon' ? 'Signed-out visitors' : 'Everyone'}
                </label>
              ))}
            </div>
          </Field>
          {needsUsing && (
            <Field label={f.command === 'SELECT' && kind === 'realtime' ? 'Who may join (condition)' : 'Which rows / files it covers (USING)'}>
              <textarea className="code-input small-code" value={f.using} onChange={(e) => setF({ ...f, using: e.target.value })} spellCheck={false} />
            </Field>
          )}
          {needsCheck && (
            <Field label="What may be written (WITH CHECK)">
              <textarea className="code-input small-code" value={f.check} onChange={(e) => setF({ ...f, check: e.target.value })} spellCheck={false} />
            </Field>
          )}
          <label className="check">
            <input type="checkbox" checked={f.restrictive} onChange={(e) => setF({ ...f, restrictive: e.target.checked })} />
            Extra condition (RESTRICTIVE): must be true in addition to the other rules
          </label>
          <div className="row-actions">
            <button className="btn ghost small" onClick={() => void tryIt(needsUsing ? f.using : f.check)}>
              Check condition
            </button>
            {checked && <span className="small muted">{checked}</span>}
          </div>
          <p className="muted small">
            Helpers: <code>auth.uid()</code> (the user's id), <code>auth.jwt()</code>, <code>auth.mfa_satisfied()</code>
            {kind === 'storage' && (
              <>
                , <code>bucket_id</code>, <code>storage.foldername(name)</code>
              </>
            )}
            {kind === 'realtime' && (
              <>
                , <code>realtime.topic()</code> (the channel name)
              </>
            )}
            . Wrap them as <code>(SELECT auth.uid())</code> so they run once per query.
          </p>
        </>
      )}
      <div className="row-actions">
        <button className="btn primary small" onClick={() => void save()}>
          {rule ? 'Save rule' : 'Add rule'}
        </button>
        <button className="btn ghost small" onClick={props.onClose}>
          Cancel
        </button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- page
export function AccessRules() {
  const [d, setD] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Kind>('table');
  const [filter, setFilter] = useState('');
  const [problemsOnly, setProblemsOnly] = useState(false);
  const [editing, setEditing] = useState<{ kind: Kind; table: string | null; rule: Rule | null } | null>(null);

  const load = useCallback(() => {
    api
      .get<Data>('/api/policies')
      .then((x) => {
        setD(x);
        setError(null);
      })
      .catch((e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const remove = async (kind: Kind, table: string | null, r: Rule) => {
    if (!(await confirm(`Delete the rule "${r.name}"?`, { detail: 'Apps lose what this rule allowed, right away.', confirmLabel: 'Delete' })))
      return;
    try {
      await api.del('/api/policies', { kind, table, name: r.name });
      toast('Rule deleted.');
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const setRls = async (t: TableInfo, on: boolean) => {
    if (
      !on &&
      !(await confirm(`Turn off access rules for "${t.name}"?`, {
        detail: 'Every signed-in user (and visitors, if allowed) could then read and change ALL rows. The rules are kept but ignored.',
        confirmLabel: 'Turn off',
        typeToConfirm: t.name,
      }))
    )
      return;
    try {
      await api.post(`/api/tables/${enc(t.name)}/rls`, { enabled: on });
      toast(on ? 'Access rules are on.' : 'Access rules are off.');
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const status = (t: TableInfo) =>
    !t.rls
      ? t.reachable
        ? { tone: 'bad' as const, text: 'Open to everyone' }
        : { tone: 'muted' as const, text: 'Rules off (apps have no access)' }
      : t.policies.some((p) => !p.restrictive)
        ? { tone: 'ok' as const, text: 'Protected' }
        : { tone: 'muted' as const, text: 'Server only (no rules yet)' };

  const tables = useMemo(
    () =>
      (d?.tables ?? []).filter(
        (t) =>
          t.name.includes(filter.toLowerCase()) &&
          (!problemsOnly || status(t).tone === 'bad' || t.policies.some((p) => p.risks.length)),
      ),
    [d, filter, problemsOnly],
  );

  const highs = d?.issues.filter((i) => i.level === 'high').length ?? 0;
  const buckets = d?.storage.buckets.map((b) => b.id) ?? [];

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <BackLink />
          <h1>Access rules</h1>
          <p className="muted">Who can read and change your data, files and private channels through the apps.</p>
        </div>
      </header>
      <ErrorBox error={error} />
      {d && d.issues.length > 0 && (
        <section className={`panel issues ${highs ? 'high' : ''}`}>
          <h3>
            <IconWarning size={16} /> {d.issues.length} thing{d.issues.length === 1 ? '' : 's'} to check
          </h3>
          <ul>
            {d.issues.map((i) => (
              <li key={`${i.object}${i.problem}`}>
                <Badge tone={i.level === 'high' ? 'bad' : 'warn'}>{i.level === 'high' ? 'Fix' : 'Check'}</Badge> <strong>{i.object}</strong>:{' '}
                {i.problem} <span className="muted">{i.fix}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="tabs">
        <button className={tab === 'table' ? 'active' : ''} onClick={() => setTab('table')}>
          Tables {d && <span className="muted small">{d.tables.length}</span>}
        </button>
        <button className={tab === 'storage' ? 'active' : ''} onClick={() => setTab('storage')}>
          Files {d && <span className="muted small">{d.storage.policies.length}</span>}
        </button>
        <button className={tab === 'realtime' ? 'active' : ''} onClick={() => setTab('realtime')}>
          Private channels {d && <span className="muted small">{d.realtime.policies.length}</span>}
        </button>
      </div>

      {d && tab === 'table' && (
        <div className="settings wide">
          <div className="row-actions">
            <input placeholder="Find a table" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ maxWidth: 260 }} />
            <label className="check">
              <input type="checkbox" checked={problemsOnly} onChange={(e) => setProblemsOnly(e.target.checked)} />
              Only tables that need attention
            </label>
          </div>
          {tables.length === 0 && (
            <p className="muted">
              {problemsOnly ? 'No table needs attention.' : <>No tables yet. <a href="#tables/+new">Make a table</a>: its rules are set here.</>}
            </p>
          )}
          {tables.map((t) => {
            const s = status(t);
            return (
              <section key={t.name} className="panel">
                <div className="panel-head">
                  <a href={`#tables/${enc(t.name)}`} className="rt-name">
                    {t.name}
                  </a>
                  <Badge tone={s.tone}>{s.text}</Badge>
                  <label className="switch" style={{ marginLeft: 'auto' }}>
                    <input type="checkbox" checked={t.rls} onChange={(e) => void setRls(t, e.currentTarget.checked)} aria-label={`Access rules for ${t.name}`} />
                    <span className="switch-track" aria-hidden="true" />
                    Rules on
                  </label>
                </div>
                {t.policies.length > 0 ? (
                  <ul className="rules">
                    {t.policies.map((r) => (
                      <RuleRow
                        key={r.name}
                        r={r}
                        onEdit={() => setEditing({ kind: 'table', table: t.name, rule: r })}
                        onDelete={() => void remove('table', t.name, r)}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="muted small">
                    {t.rls ? 'No rules: apps can’t reach this table; only your server code (service key) can.' : 'No rules.'}
                  </p>
                )}
                <div className="row-actions">
                  <button className="btn small" onClick={() => setEditing({ kind: 'table', table: t.name, rule: null })}>
                    Add rule
                  </button>
                </div>
              </section>
            );
          })}
        </div>
      )}

      {d && tab === 'storage' && (
        <div className="settings wide">
          {d.storage.buckets.length === 0 && <p className="muted">No buckets yet. Create one in Storage.</p>}
          {[...d.storage.buckets.map((b) => b.id), null].map((b) => {
            const rules = d.storage.policies.filter((p) => (b === null ? !buckets.includes(p.bucket ?? '') : p.bucket === b));
            if (b === null && !rules.length) return null;
            const bk = d.storage.buckets.find((x) => x.id === b);
            return (
              <section key={b ?? '*'} className="panel">
                <div className="panel-head">
                  <span className="rt-name">{b ?? 'Rules for several or all buckets'}</span>
                  {bk && (
                    <Badge tone={bk.public ? 'warn' : 'ok'}>{bk.public ? 'Public bucket: anyone with the link can download' : 'Private bucket'}</Badge>
                  )}
                </div>
                {rules.length ? (
                  <ul className="rules">
                    {rules.map((r) => (
                      <RuleRow
                        key={r.name}
                        r={r}
                        onEdit={() => setEditing({ kind: 'storage', table: null, rule: r })}
                        onDelete={() => void remove('storage', null, r)}
                      />
                    ))}
                  </ul>
                ) : (
                  <p className="muted small">No rules: apps can’t list, upload or {bk?.public ? 'change' : 'download'} files here.</p>
                )}
              </section>
            );
          })}
          <div className="row-actions">
            <button className="btn small" disabled={!buckets.length} onClick={() => setEditing({ kind: 'storage', table: null, rule: null })}>
              Add rule
            </button>
          </div>
        </div>
      )}

      {d && tab === 'realtime' && (
        <div className="settings wide">
          <section className="panel">
            <p className="muted small">
              Private channels (<code>{"{ config: { private: true } }"}</code>) need a rule to join (receive) and another to send. No rules
              means nobody can use them. Public channels don't use rules: turn them off in Realtime if every channel must be private.
            </p>
            {d.realtime.policies.length ? (
              <ul className="rules">
                {d.realtime.policies.map((r) => (
                  <RuleRow
                    key={r.name}
                    r={r}
                    onEdit={() => setEditing({ kind: 'realtime', table: null, rule: r })}
                    onDelete={() => void remove('realtime', null, r)}
                  />
                ))}
              </ul>
            ) : (
              <p className="muted">No rules yet.</p>
            )}
            <div className="row-actions">
              <button className="btn small" onClick={() => setEditing({ kind: 'realtime', table: null, rule: null })}>
                Add rule
              </button>
            </div>
          </section>
        </div>
      )}

      {editing && (
        <RuleEditor
          kind={editing.kind}
          table={editing.table}
          rule={editing.rule}
          buckets={buckets}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
    </div>
  );
}
