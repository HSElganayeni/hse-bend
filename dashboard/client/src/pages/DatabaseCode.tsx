// Database page, Functions and Triggers tabs: code that runs inside the database.
// Functions can be called by apps (supabase.rpc) or run by triggers; triggers run a function when rows change.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { confirm, toast } from '../ui/feedback';
import { Badge, Empty, ErrorBox, Field, Modal, Skeleton } from '../ui/kit';
import { IconPlus } from '../ui/icons';

// ---------------------------------------------------------------- functions
interface DbFn {
  oid: number;
  schema: string;
  name: string;
  args: string;
  identity: string;
  returns: string;
  language: string;
  security_definer: boolean;
  full_rights: boolean;
  volatility: 'volatile' | 'stable' | 'immutable';
  body: string;
  search_path: string | null;
  comment: string | null;
  anon: boolean;
  authenticated: boolean;
  is_trigger: boolean;
  triggers: { table: string; name: string }[];
}
type Access = 'none' | 'authenticated' | 'anon';
interface FnForm {
  oid: number | null;
  schema: string;
  name: string;
  args: string;
  returns: string;
  language: 'plpgsql' | 'sql';
  body: string;
  security: 'invoker' | 'definer' | 'definer_full';
  safePath: boolean;
  volatility: 'volatile' | 'stable' | 'immutable';
  access: Access;
  comment: string;
}
const accessOf = (f: DbFn): Access => (f.anon ? 'anon' : f.authenticated ? 'authenticated' : 'none');
const ACCESS_LABEL: Record<Access, string> = { none: 'server only', authenticated: 'signed-in users', anon: 'anyone' };

const TEMPLATES: { id: string; label: string; form: Partial<FnForm> }[] = [
  {
    id: 'blank',
    label: 'Blank (PL/pgSQL)',
    form: { name: '', args: '', returns: 'integer', language: 'plpgsql', body: '\nBEGIN\n  RETURN 1;\nEND;\n', access: 'authenticated' },
  },
  {
    id: 'sql',
    label: 'One SQL query (e.g. a count for apps)',
    form: { name: 'my_note_count', args: '', returns: 'bigint', language: 'sql', volatility: 'stable', body: '\n  SELECT count(*) FROM public.notes WHERE user_id = auth.uid();\n', access: 'authenticated' },
  },
  {
    id: 'updated_at',
    label: 'Set updated_at (for a trigger)',
    form: { name: 'set_updated_at', args: '', returns: 'trigger', language: 'plpgsql', body: '\nBEGIN\n  NEW.updated_at := now();\n  RETURN NEW;\nEND;\n', access: 'none' },
  },
];
const blankForm = (schema: string): FnForm => ({
  oid: null,
  schema,
  name: '',
  args: '',
  returns: 'integer',
  language: 'plpgsql',
  body: '',
  security: 'invoker',
  safePath: true,
  volatility: 'volatile',
  access: 'authenticated',
  comment: '',
});

export function DbFunctions() {
  const [list, setList] = useState<DbFn[] | null>(null);
  const [schemas, setSchemas] = useState<string[]>(['public']);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<FnForm | null>(null);

  const load = useCallback(
    () =>
      api
        .get<{ functions: DbFn[]; schemas: string[] }>('/api/db-functions')
        .then((d) => {
          setList(d.functions);
          setSchemas(d.schemas);
        })
        .catch((e) => setError(e.message)),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const open = (f: DbFn) =>
    setForm({
      oid: f.oid,
      schema: f.schema,
      name: f.name,
      args: f.args,
      returns: f.returns,
      language: f.language === 'sql' ? 'sql' : 'plpgsql',
      body: f.body,
      security: !f.security_definer ? 'invoker' : f.full_rights ? 'definer_full' : 'definer',
      safePath: f.search_path !== null,
      volatility: f.volatility,
      access: accessOf(f),
      comment: f.comment ?? '',
    });

  return (
    <>
      <div className="proj-head db-tab-head">
        <p className="muted small" style={{ margin: 0 }}>
          Code that runs inside the database. Apps call a function with <span className="mono">supabase.rpc(&apos;name&apos;, {'{ … }'})</span>;
          a trigger runs one when rows change.
        </p>
        <div className="row-actions">
          <select
            aria-label="New function from a template"
            value=""
            onChange={(e) => {
              const t = TEMPLATES.find((x) => x.id === e.target.value);
              if (t) setForm({ ...blankForm(schemas[0] ?? 'public'), ...t.form });
            }}
          >
            <option value="">+ New function…</option>
            {TEMPLATES.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </div>
      </div>
      <ErrorBox error={error} />
      {!list ? (
        <Skeleton lines={5} />
      ) : list.length === 0 ? (
        <Empty title="No database functions yet">Pick a template above to start one.</Empty>
      ) : (
        <section className="panel">
          <table className="grid fit db-list">
            <thead>
              <tr>
                <th>Function</th>
                <th style={{ width: 150 }}>Returns</th>
                <th style={{ width: 150 }}>Apps can call it</th>
                <th style={{ width: 170 }}></th>
              </tr>
            </thead>
            <tbody>
              {list.map((f) => (
                <tr key={f.oid} className="db-row" onClick={() => open(f)}>
                  <td>
                    <span className="mono">
                      {f.schema !== 'public' && <span className="muted">{f.schema}.</span>}
                      <b>{f.name}</b>
                      <span className="muted">({f.identity})</span>
                    </span>
                    {f.comment && <div className="muted small" dir="auto">{f.comment}</div>}
                  </td>
                  <td className="mono small">{f.returns}</td>
                  <td className="small">
                    {f.is_trigger ? (
                      <span className="muted">— (trigger)</span>
                    ) : f.schema !== 'public' ? (
                      <span className="muted" title={`The API serves the public schema; ${f.schema} functions are for access rules and other functions`}>
                        not through the API
                      </span>
                    ) : (
                      ACCESS_LABEL[accessOf(f)]
                    )}
                  </td>
                  <td className="small" style={{ textAlign: 'right' }}>
                    {f.security_definer && (f.full_rights ? <Badge tone="bad">full rights</Badge> : <Badge tone="warn">runs as owner</Badge>)}{' '}
                    {f.triggers.length > 0 && (
                      <Badge tone="muted">
                        {f.triggers.length} trigger{f.triggers.length > 1 ? 's' : ''}
                      </Badge>
                    )}{' '}
                    <span className="muted">{f.language}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {form && (
        <FunctionModal
          form={form}
          schemas={schemas}
          usedBy={list?.find((f) => f.oid === form.oid)?.triggers ?? []}
          onClose={() => setForm(null)}
          onSaved={async (msg) => {
            setForm(null);
            toast(msg);
            await load();
          }}
        />
      )}
    </>
  );
}

function FunctionModal(props: { form: FnForm; schemas: string[]; usedBy: { table: string; name: string }[]; onClose: () => void; onSaved: (msg: string) => void }) {
  const [f, setF] = useState<FnForm>(props.form);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<FnForm>) => setF((x) => ({ ...x, ...p }));
  const editing = f.oid !== null;
  const isTrigger = f.returns.trim().toLowerCase() === 'trigger';

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/db-functions', {
        oid: f.oid,
        schema: f.schema,
        name: f.name.trim(),
        args: f.args,
        returns: f.returns,
        language: f.language,
        body: f.body,
        security: f.security,
        searchPath: f.security !== 'invoker' && f.safePath ? '' : null,
        volatility: f.volatility,
        access: isTrigger ? 'none' : f.access,
        comment: f.comment,
      });
      props.onSaved(`${f.name} saved`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!(await confirm(`Delete the function ${f.name}?`, { detail: 'Apps calling it get an error from then on.', confirmLabel: 'Delete' }))) return;
    try {
      await api.del(`/api/db-functions/${f.oid}`);
      props.onSaved(`${f.name} deleted`);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Modal
      wide
      title={editing ? `Function ${f.name}` : 'New database function'}
      onClose={() => !busy && props.onClose()}
      footer={
        <>
          {editing && (
            <button className="btn ghost danger" onClick={remove} disabled={busy || props.usedBy.length > 0} title={props.usedBy.length ? 'Triggers use it' : ''}>
              Delete
            </button>
          )}
          <span className="spacer" />
          <button className="btn" onClick={props.onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={busy || !f.name.trim() || !f.body.trim()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <div className="db-form">
        <Field label="Name">
          <div className="input-row">
            {props.schemas.length > 1 && (
              <select value={f.schema} onChange={(e) => set({ schema: e.target.value })} aria-label="Schema" style={{ width: 120 }}>
                {props.schemas.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            )}
            <input className="mono" value={f.name} placeholder="order_total" onChange={(e) => set({ name: e.target.value.toLowerCase() })} />
          </div>
        </Field>
        <Field label="Arguments" hint="e.g.  order_id bigint, qty int DEFAULT 1  (empty = none)">
          <input className="mono" value={f.args} placeholder="order_id bigint" onChange={(e) => set({ args: e.target.value })} />
        </Field>
        <Field label="Returns" hint="void, integer, text, boolean, jsonb, setof orders, trigger…">
          <input className="mono" list="db-returns" value={f.returns} onChange={(e) => set({ returns: e.target.value })} />
          <datalist id="db-returns">
            {['void', 'integer', 'bigint', 'numeric', 'text', 'boolean', 'jsonb', 'uuid', 'timestamptz', 'trigger'].map((t) => (
              <option key={t} value={t} />
            ))}
          </datalist>
        </Field>
        <Field label="Language">
          <div className="seg">
            {(['plpgsql', 'sql'] as const).map((l) => (
              <button key={l} type="button" className={f.language === l ? 'active' : ''} onClick={() => set({ language: l })}>
                {l === 'plpgsql' ? 'PL/pgSQL' : 'SQL'}
              </button>
            ))}
          </div>
        </Field>
      </div>
      <Field label="Body" hint={f.language === 'plpgsql' ? 'BEGIN … END; — what goes between the $$ quotes' : 'one or more SQL statements; the last one gives the result'}>
        <textarea className="code-input small-code db-body" spellCheck={false} value={f.body} onChange={(e) => set({ body: e.target.value })} />
      </Field>
      <div className="db-form">
        {!isTrigger && (
          <Field
            label={f.schema === 'public' ? 'Apps can call it' : 'Who may run it'}
            hint={
              f.schema !== 'public'
                ? `the API serves public only: here this is for access rules and other functions`
                : f.access === 'anon'
                  ? 'also people who are not signed in'
                  : f.access === 'none'
                    ? 'only your server (service key)'
                    : undefined
            }
          >
            <select value={f.access} onChange={(e) => set({ access: e.target.value as Access })}>
              <option value="authenticated">Signed-in users</option>
              <option value="anon">Anyone (also not signed in)</option>
              <option value="none">Server only</option>
            </select>
          </Field>
        )}
        <Field
          label="Runs as"
          hint={
            f.security === 'invoker'
              ? 'the caller: access rules apply (recommended)'
              : f.security === 'definer'
                ? 'skips access rules, uses your tables only: check auth.uid() yourself'
                : 'the database superuser: can do anything on this server. Only if limited rights are not enough'
          }
        >
          <select value={f.security} onChange={(e) => set({ security: e.target.value as FnForm['security'] })}>
            <option value="invoker">The caller</option>
            <option value="definer">Owner, limited rights</option>
            <option value="definer_full">Owner, full rights (risky)</option>
          </select>
        </Field>
        {f.security !== 'invoker' && (
          <Field label="Safe search path" hint="recommended: write table names with their schema (public.orders)">
            <label className="switch">
              <input type="checkbox" checked={f.safePath} onChange={(e) => set({ safePath: e.target.checked })} />
              <span className="switch-track" aria-hidden="true" />
              {f.safePath ? 'on' : 'off'}
            </label>
          </Field>
        )}
        <Field label="Volatility" hint="stable / immutable only read: faster, allowed in more places">
          <select value={f.volatility} onChange={(e) => set({ volatility: e.target.value as FnForm['volatility'] })}>
            <option value="volatile">volatile (can change data)</option>
            <option value="stable">stable (reads only)</option>
            <option value="immutable">immutable (same input, same result)</option>
          </select>
        </Field>
      </div>
      <Field label="Description (optional)">
        <input dir="auto" value={f.comment} onChange={(e) => set({ comment: e.target.value })} />
      </Field>
      {props.usedBy.length > 0 && (
        <p className="muted small">Used by: {props.usedBy.map((t) => `${t.name} on ${t.table}`).join(', ')}.</p>
      )}
      <ErrorBox error={error} />
    </Modal>
  );
}

// ---------------------------------------------------------------- triggers
interface DbTrg {
  oid: number;
  schema: string;
  table: string;
  name: string;
  timing: 'BEFORE' | 'AFTER' | 'INSTEAD OF';
  events: string[];
  columns: string[];
  level: 'row' | 'statement';
  function: string;
  enabled: boolean;
  condition: string | null;
}
interface TrgForm {
  oid: number | null;
  table: string; // schema.table
  name: string;
  timing: 'BEFORE' | 'AFTER';
  events: string[];
  columns: string[];
  level: 'row' | 'statement';
  function: string;
  condition: string;
}
const EVENTS = ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'];

export function DbTriggers() {
  const [data, setData] = useState<{ triggers: DbTrg[]; tables: { schema: string; name: string; columns: string[] }[] } | null>(null);
  const [fns, setFns] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<TrgForm | null>(null);

  const load = useCallback(async () => {
    try {
      const [t, f] = await Promise.all([
        api.get<{ triggers: DbTrg[]; tables: { schema: string; name: string; columns: string[] }[] }>('/api/db-triggers'),
        api.get<{ functions: DbFn[] }>('/api/db-functions'),
      ]);
      setData(t);
      setFns(f.functions.filter((x) => x.is_trigger && !x.identity).map((x) => `${x.schema}.${x.name}`));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (t: DbTrg) => {
    try {
      await api.post(`/api/db-triggers/${t.oid}/enabled`, { enabled: !t.enabled });
      toast(`${t.name} is ${t.enabled ? 'off' : 'on'}`);
    } catch (e) {
      setError((e as Error).message);
    }
    await load();
  };
  const newForm = (): TrgForm => ({
    oid: null,
    table: data?.tables[0] ? `${data.tables[0].schema}.${data.tables[0].name}` : '',
    name: '',
    timing: 'BEFORE',
    events: ['UPDATE'],
    columns: [],
    level: 'row',
    function: fns[0] ?? '',
    condition: '',
  });

  return (
    <>
      <div className="proj-head db-tab-head">
        <p className="muted small" style={{ margin: 0 }}>
          A trigger runs a function when rows of a table are added, changed or deleted (e.g. keep <span className="mono">updated_at</span>{' '}
          current). Webhooks are in Jobs &amp; Webhooks.
        </p>
        <button className="btn primary small" onClick={() => setForm(newForm())} disabled={!data?.tables.length}>
          <IconPlus size={14} /> New trigger
        </button>
      </div>
      <ErrorBox error={error} />
      {!data ? (
        <Skeleton lines={4} />
      ) : data.triggers.length === 0 ? (
        <Empty title="No triggers yet">
          {'First make a function that returns trigger (Functions tab, template “Set updated_at”), then a trigger that runs it.'}
        </Empty>
      ) : (
        <section className="panel">
          <table className="grid fit db-list">
            <thead>
              <tr>
                <th>Trigger</th>
                <th>Table</th>
                <th>When</th>
                <th>Runs</th>
                <th style={{ width: 70 }}>On</th>
              </tr>
            </thead>
            <tbody>
              {data.triggers.map((t) => (
                <tr
                  key={t.oid}
                  className="db-row"
                  onClick={() =>
                    setForm({
                      oid: t.oid,
                      table: `${t.schema}.${t.table}`,
                      name: t.name,
                      timing: t.timing === 'AFTER' ? 'AFTER' : 'BEFORE',
                      events: t.events,
                      columns: t.columns,
                      level: t.level,
                      function: t.function,
                      condition: t.condition ?? '',
                    })
                  }
                >
                  <td className="mono">
                    <b>{t.name}</b>
                  </td>
                  <td className="mono small">{t.schema === 'public' ? t.table : `${t.schema}.${t.table}`}</td>
                  <td className="small">
                    {t.timing.toLowerCase()} {t.events.join(' / ').toLowerCase()}
                    {t.columns.length > 0 && <span className="muted"> of {t.columns.join(', ')}</span>}
                    {t.level === 'statement' && <span className="muted"> (once per statement)</span>}
                    {t.condition && <span className="muted"> · when …</span>}
                  </td>
                  <td className="mono small">{t.function}()</td>
                  <td onClick={(e) => e.stopPropagation()}>
                    <label className="switch" title={t.enabled ? 'On: click to pause it' : 'Paused: click to turn it on'}>
                      <input type="checkbox" checked={t.enabled} onChange={() => toggle(t)} />
                      <span className="switch-track" aria-hidden="true" />
                    </label>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {form && data && (
        <TriggerModal
          form={form}
          tables={data.tables}
          functions={fns}
          onClose={() => setForm(null)}
          onSaved={async (msg) => {
            setForm(null);
            toast(msg);
            await load();
          }}
        />
      )}
    </>
  );
}

function TriggerModal(props: {
  form: TrgForm;
  tables: { schema: string; name: string; columns: string[] }[];
  functions: string[];
  onClose: () => void;
  onSaved: (msg: string) => void;
}) {
  const [f, setF] = useState<TrgForm>(props.form);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = (p: Partial<TrgForm>) => setF((x) => ({ ...x, ...p }));
  const editing = f.oid !== null;
  const table = props.tables.find((t) => `${t.schema}.${t.name}` === f.table);
  const statementOnly = f.events.includes('TRUNCATE');

  const save = async () => {
    setBusy(true);
    setError(null);
    const [schema, tbl] = f.table.split('.');
    try {
      await api.post('/api/db-triggers', {
        oid: f.oid,
        schema,
        table: tbl,
        name: f.name.trim(),
        timing: f.timing,
        events: f.events,
        columns: f.events.includes('UPDATE') ? f.columns : [],
        level: statementOnly ? 'statement' : f.level,
        function: f.function,
        condition: f.condition,
      });
      props.onSaved(`${f.name} saved`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!(await confirm(`Delete the trigger ${f.name}?`, { detail: 'Its function stays.', confirmLabel: 'Delete' }))) return;
    try {
      await api.del(`/api/db-triggers/${f.oid}`);
      props.onSaved(`${f.name} deleted`);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Modal
      wide
      title={editing ? `Trigger ${f.name}` : 'New trigger'}
      onClose={() => !busy && props.onClose()}
      footer={
        <>
          {editing && (
            <button className="btn ghost danger" onClick={remove} disabled={busy}>
              Delete
            </button>
          )}
          <span className="spacer" />
          <button className="btn" onClick={props.onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={busy || !f.name.trim() || !f.events.length || !f.function}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <div className="db-form">
        <Field label="Table">
          <select value={f.table} onChange={(e) => set({ table: e.target.value, columns: [] })}>
            {props.tables.map((t) => (
              <option key={`${t.schema}.${t.name}`} value={`${t.schema}.${t.name}`}>
                {t.schema === 'public' ? t.name : `${t.schema}.${t.name}`}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Name">
          <input className="mono" value={f.name} placeholder="orders_updated_at" onChange={(e) => set({ name: e.target.value.toLowerCase() })} />
        </Field>
        <Field label="Runs" hint="before: can change or stop the row · after: sees the saved row">
          <div className="seg">
            {(['BEFORE', 'AFTER'] as const).map((t) => (
              <button key={t} type="button" className={f.timing === t ? 'active' : ''} onClick={() => set({ timing: t })}>
                {t.toLowerCase()}
              </button>
            ))}
          </div>
        </Field>
        <Field label="When rows are">
          <div className="db-checks">
            {EVENTS.map((ev) => (
              <label key={ev} className="db-check">
                <input
                  type="checkbox"
                  checked={f.events.includes(ev)}
                  onChange={(e) => set({ events: e.target.checked ? [...f.events, ev] : f.events.filter((x) => x !== ev) })}
                />
                {ev === 'INSERT' ? 'added' : ev === 'UPDATE' ? 'changed' : ev === 'DELETE' ? 'deleted' : 'all emptied (truncate)'}
              </label>
            ))}
          </div>
        </Field>
      </div>
      {f.events.includes('UPDATE') && table && (
        <Field label="Only when these columns change (optional)">
          <div className="db-checks">
            {table.columns.map((c) => (
              <label key={c} className="db-check mono">
                <input
                  type="checkbox"
                  checked={f.columns.includes(c)}
                  onChange={(e) => set({ columns: e.target.checked ? [...f.columns, c] : f.columns.filter((x) => x !== c) })}
                />
                {c}
              </label>
            ))}
          </div>
        </Field>
      )}
      <div className="db-form">
        <Field label="Function to run" hint={props.functions.length ? 'functions that return trigger' : 'make one first on the Functions tab'}>
          <select value={f.function} onChange={(e) => set({ function: e.target.value })}>
            {!props.functions.includes(f.function) && <option value={f.function}>{f.function || '—'}</option>}
            {props.functions.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
        </Field>
        <Field label="For" hint={statementOnly ? 'truncate runs once per statement' : undefined}>
          <div className="seg">
            {(['row', 'statement'] as const).map((l) => (
              <button key={l} type="button" disabled={statementOnly} className={(statementOnly ? 'statement' : f.level) === l ? 'active' : ''} onClick={() => set({ level: l })}>
                {l === 'row' ? 'each row' : 'once per statement'}
              </button>
            ))}
          </div>
        </Field>
      </div>
      <Field label="Only if (optional)" hint="a condition, e.g.  OLD.status IS DISTINCT FROM NEW.status">
        <input className="mono" value={f.condition} onChange={(e) => set({ condition: e.target.value })} />
      </Field>
      <ErrorBox error={error} />
    </Modal>
  );
}
