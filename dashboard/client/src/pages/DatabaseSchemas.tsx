// Database page, Schemas and Browse tabs: which schemas the API serves, and a read-only look at
// any table (the stack's own too: auth, storage…), secrets hidden.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { toast } from '../ui/feedback';
import { Badge, Empty, ErrorBox, Field, Modal, Skeleton } from '../ui/kit';
import { IconPlus } from '../ui/icons';

interface Schema {
  name: string;
  app: boolean;
  exposed: boolean;
  tables: number;
  functions: number;
}

export function DbSchemas() {
  const [list, setList] = useState<Schema[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const load = useCallback(
    () =>
      api
        .get<{ schemas: Schema[] }>('/api/schemas')
        .then((d) => setList(d.schemas))
        .catch((e) => setError(e.message)),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (s: Schema) => {
    if (!list) return;
    setBusy(true);
    setError(null);
    const next = list.filter((x) => x.exposed && x.name !== s.name).map((x) => x.name);
    if (!s.exposed) next.push(s.name);
    try {
      await api.put('/api/schemas/exposed', { schemas: next });
      toast(s.exposed ? `${s.name} is no longer served by the API` : `${s.name} is now served by the API`);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
    await load();
  };

  return (
    <>
      <div className="proj-head db-tab-head">
        <p className="muted small" style={{ margin: 0 }}>
          A schema is a folder of tables and functions. The API serves <span className="mono">public</span>; turn others on to let apps
          use them with <span className="mono">supabase.schema(&apos;api&apos;)</span>. Keep helper code in a schema that is off (e.g.{' '}
          <span className="mono">private</span>). Set per environment.
        </p>
        <button className="btn primary small" onClick={() => setCreating(true)}>
          <IconPlus size={14} /> New schema
        </button>
      </div>
      <ErrorBox error={error} />
      {!list ? (
        <Skeleton lines={4} />
      ) : (
        <section className="panel">
          <table className="grid fit db-list">
            <thead>
              <tr>
                <th>Schema</th>
                <th style={{ width: 120 }}>Tables</th>
                <th style={{ width: 120 }}>Functions</th>
                <th style={{ width: 200 }}>Served by the API</th>
              </tr>
            </thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.name}>
                  <td className="mono">
                    <b>{s.name}</b> {!s.app && <Badge tone="muted">the stack&apos;s</Badge>}
                  </td>
                  <td className="small">{s.tables}</td>
                  <td className="small">{s.functions}</td>
                  <td>
                    {!s.app ? (
                      <span className="muted small">through its own API</span>
                    ) : s.name === 'public' ? (
                      <span className="muted small">always</span>
                    ) : (
                      <label className="switch">
                        <input type="checkbox" checked={s.exposed} disabled={busy} onChange={() => toggle(s)} />
                        <span className="switch-track" aria-hidden="true" />
                        {s.exposed ? 'on' : 'off'}
                      </label>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {creating && (
        <NewSchema
          onClose={() => setCreating(false)}
          onDone={async (name) => {
            setCreating(false);
            toast(`Schema ${name} made`);
            await load();
          }}
        />
      )}
    </>
  );
}

function NewSchema({ onClose, onDone }: { onClose: () => void; onDone: (name: string) => void }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const go = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/schemas', { name });
      onDone(name);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title="New schema"
      onClose={() => !busy && onClose()}
      footer={
        <>
          <button className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button className="btn primary" onClick={go} disabled={busy || !name}>
            Create
          </button>
        </>
      }
    >
      <Field label="Name" hint="e.g. api (for apps, once turned on) or private (helpers, never served)">
        <input className="mono" value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="api" />
      </Field>
      <p className="muted small">It starts off: the API serves it only after you turn it on. New tables get the same rights as in public (access rules decide which rows).</p>
      <ErrorBox error={error} />
    </Modal>
  );
}

// ---------------------------------------------------------------- browse (read only)
interface Col {
  name: string;
  type: string;
  hidden: boolean;
}
export function DbBrowse() {
  const [schemas, setSchemas] = useState<Schema[]>([]);
  const [schema, setSchema] = useState('auth');
  const [tables, setTables] = useState<{ name: string; kind: string; rows: number }[] | null>(null);
  const [table, setTable] = useState<string | null>(null);
  const [data, setData] = useState<{ columns: Col[]; rows: Record<string, unknown>[]; more: boolean; offset: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<{ schemas: Schema[] }>('/api/schemas')
      .then((d) => setSchemas(d.schemas))
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    setTables(null);
    setTable(null);
    setData(null);
    api
      .get<{ tables: { name: string; kind: string; rows: number }[] }>(`/api/browse/${encodeURIComponent(schema)}`)
      .then((d) => setTables(d.tables))
      .catch((e) => setError(e.message));
  }, [schema]);
  const open = (t: string, offset = 0) => {
    setTable(t);
    setError(null);
    api
      .get<NonNullable<typeof data>>(`/api/browse/${encodeURIComponent(schema)}/${encodeURIComponent(t)}?offset=${offset}`)
      .then(setData)
      .catch((e) => setError(e.message));
  };

  return (
    <>
      <div className="proj-head db-tab-head">
        <p className="muted small" style={{ margin: 0 }}>
          Look at any table, the stack&apos;s own too. Read only: passwords, tokens and keys are never shown. Change data in the Table
          Editor (public) or with SQL.
        </p>
        <select data-filter value={schema} onChange={(e) => setSchema(e.target.value)} aria-label="Schema" style={{ width: 180 }}>
          {schemas.map((s) => (
            <option key={s.name} value={s.name}>
              {s.name}
            </option>
          ))}
        </select>
      </div>
      <ErrorBox error={error} />
      <div className="db-browse">
        <aside className="panel db-browse-list">
          {!tables ? (
            <Skeleton lines={5} />
          ) : tables.length === 0 ? (
            <p className="muted small">No tables in {schema}.</p>
          ) : (
            tables.map((t) => (
              <button key={t.name} className={`db-browse-item${table === t.name ? ' active' : ''}`} onClick={() => open(t.name)}>
                <span className="mono">{t.name}</span>
                <span className="muted small">{t.kind === 'table' ? `~${t.rows}` : t.kind}</span>
              </button>
            ))
          )}
        </aside>
        <section className="panel db-browse-rows">
          {!table ? (
            <Empty title="Pick a table">Its first rows show here.</Empty>
          ) : !data ? (
            <Skeleton lines={6} />
          ) : (
            <>
              <div className="table-scroll">
                <table className="grid">
                  <thead>
                    <tr>
                      {data.columns.map((c) => (
                        <th key={c.name} title={c.type}>
                          {c.name}
                          {c.hidden && <span className="muted"> (hidden)</span>}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.rows.map((r, i) => (
                      <tr key={i}>
                        {data.columns.map((c) => (
                          <td key={c.name} className="small" dir="auto">
                            {r[c.name] === null ? <span className="muted">NULL</span> : String(r[c.name])}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="row-actions" style={{ marginTop: 10 }}>
                <span className="muted small">
                  Rows {data.rows.length ? data.offset + 1 : 0}–{data.offset + data.rows.length}
                </span>
                <button className="btn small" disabled={data.offset === 0} onClick={() => open(table, Math.max(0, data.offset - 50))}>
                  Previous
                </button>
                <button className="btn small" disabled={!data.more} onClick={() => open(table, data.offset + 50)}>
                  Next
                </button>
              </div>
            </>
          )}
        </section>
      </div>
    </>
  );
}
