// Database: enums (fixed lists of values), database functions and triggers (docs/TECHNICAL.md, Dashboard → Database).
import { useCallback, useEffect, useState } from 'react';
import { api, enc } from '../api';
import { confirm, promptText, toast } from '../ui/feedback';
import { Empty, ErrorBox, Field, Modal, Skeleton } from '../ui/kit';
import { IconEdit, IconPlus, IconTrash } from '../ui/icons';
import { reloadEnums } from './Tables';
import { DbFunctions, DbTriggers } from './DatabaseCode';
import { DbBrowse, DbSchemas } from './DatabaseSchemas';
import { BackLink } from '../ui/back';

type Tab = 'enums' | 'functions' | 'triggers' | 'schemas' | 'browse';
const TABS: { id: Tab; label: string }[] = [
  { id: 'functions', label: 'Functions' },
  { id: 'triggers', label: 'Triggers' },
  { id: 'enums', label: 'Enums' },
  { id: 'schemas', label: 'Schemas' },
  { id: 'browse', label: 'Browse' },
];
const tabFromHash = (): Tab => {
  const t = window.location.hash.split('/')[1] as Tab;
  return TABS.some((x) => x.id === t) ? t : 'functions';
};

export function Database() {
  const [tab, setTab] = useState<Tab>(tabFromHash());
  useEffect(() => {
    const on = () => setTab(tabFromHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <BackLink />
          <h1>Database</h1>
          <p className="muted">Functions and triggers that run inside the database, enums (fixed lists of values), schemas, and a read-only look at any table.</p>
        </div>
      </header>
      <nav className="tabs" aria-label="Database">
        {TABS.map((t) => (
          <button key={t.id} className={tab === t.id ? 'active' : ''} onClick={() => (window.location.hash = `#database/${t.id}`)}>
            {t.label}
          </button>
        ))}
      </nav>
      {tab === 'enums' && <Enums />}
      {tab === 'functions' && <DbFunctions />}
      {tab === 'triggers' && <DbTriggers />}
      {tab === 'schemas' && <DbSchemas />}
      {tab === 'browse' && <DbBrowse />}
    </div>
  );
}

interface Enum {
  name: string;
  values: string[];
  used_by: { table: string; column: string }[];
}

function Enums() {
  const [list, setList] = useState<Enum[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(
    () =>
      api
        .get<{ enums: Enum[] }>('/api/enums')
        .then((d) => {
          setList(d.enums);
          reloadEnums();
        })
        .catch((e) => setError(e.message)),
    [],
  );
  useEffect(() => {
    void load();
  }, [load]);

  const act = async (fn: () => Promise<unknown>, done: string) => {
    setError(null);
    try {
      await fn();
      toast(done);
    } catch (e) {
      setError((e as Error).message);
    }
    await load();
  };

  const rename = async (e: Enum) => {
    const to = await promptText(`New name for ${e.name}`, { placeholder: e.name, confirmLabel: 'Rename' });
    if (to && to !== e.name) await act(() => api.patch(`/api/enums/${enc(e.name)}`, { rename: to.trim() }), `Renamed to ${to.trim()}`);
  };
  const addValue = async (e: Enum) => {
    const v = await promptText(`Add a value to ${e.name}`, { placeholder: 'e.g. refunded', confirmLabel: 'Add' });
    if (v?.trim()) await act(() => api.patch(`/api/enums/${enc(e.name)}`, { add: v.trim() }), `"${v.trim()}" added`);
  };
  const renameValue = async (e: Enum, from: string) => {
    const to = await promptText(`Rename "${from}" (rows that have it show the new name)`, { placeholder: from, confirmLabel: 'Rename' });
    if (to?.trim() && to.trim() !== from)
      await act(() => api.patch(`/api/enums/${enc(e.name)}`, { renameValue: { from, to: to.trim() } }), `"${from}" is now "${to.trim()}"`);
  };
  const remove = async (e: Enum) => {
    if (!(await confirm(`Delete the list ${e.name}?`, { confirmLabel: 'Delete' }))) return;
    await act(() => api.del(`/api/enums/${enc(e.name)}`), `${e.name} deleted`);
  };

  return (
    <>
      <div className="proj-head db-tab-head">
        <p className="muted small" style={{ margin: 0 }}>
          Fixed lists of values (e.g. an order&rsquo;s status). Use one as a column&rsquo;s type in the Table Editor; the grid then shows a
          dropdown, and the database refuses anything not in the list.
        </p>
        <button className="btn primary small" onClick={() => setCreating(true)}>
          <IconPlus size={14} /> New enum
        </button>
      </div>
      <ErrorBox error={error} />
      {!list ? (
        <Skeleton lines={5} />
      ) : list.length === 0 ? (
        <Empty title="No enums yet" action={<button className="btn primary" onClick={() => setCreating(true)}>New enum</button>}>
          Make a list like <span className="mono">order_status</span>: pending, paid, shipped.
        </Empty>
      ) : (
        <div className="db-enums">
          {list.map((e) => (
            <section className="panel" key={e.name}>
              <div className="proj-head">
                <h3 className="mono" style={{ margin: 0 }}>
                  {e.name}
                </h3>
                <div className="row-actions">
                  <button className="btn small ghost" onClick={() => rename(e)} title="Rename the list">
                    <IconEdit size={14} /> Rename
                  </button>
                  <button
                    className="btn small ghost danger"
                    onClick={() => remove(e)}
                    disabled={e.used_by.length > 0}
                    title={e.used_by.length ? 'Columns still use it' : 'Delete the list'}
                  >
                    <IconTrash size={14} />
                  </button>
                </div>
              </div>
              <div className="db-values">
                {e.values.map((v) => (
                  <button key={v} className="db-value" dir="auto" onClick={() => renameValue(e, v)} title="Rename this value">
                    {v}
                  </button>
                ))}
                <button className="btn small" onClick={() => addValue(e)}>
                  <IconPlus size={13} /> Add value
                </button>
              </div>
              <p className="muted small" style={{ marginBottom: 0 }}>
                {e.used_by.length ? (
                  <>Used by {e.used_by.map((u) => `${u.table}.${u.column}`).join(', ')}.</>
                ) : (
                  'Not used by any column yet.'
                )}{' '}
                A value can be added or renamed, not removed (a database rule): to drop one, make a new list and change the columns to it.
              </p>
            </section>
          ))}
        </div>
      )}
      {creating && (
        <NewEnum
          onClose={() => setCreating(false)}
          onDone={async (name) => {
            setCreating(false);
            toast(`${name} made`);
            await load();
          }}
        />
      )}
    </>
  );
}

function NewEnum({ onClose, onDone }: { onClose: () => void; onDone: (name: string) => void }) {
  const [name, setName] = useState('');
  const [values, setValues] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = values
    .split(/[\n,]/)
    .map((v) => v.trim())
    .filter(Boolean);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/enums', { name: name.trim(), values: list });
      onDone(name.trim());
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title="New enum"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !name.trim() || !list.length} onClick={save}>
            Create
          </button>
        </>
      }
    >
      <Field label="Name" hint="lowercase letters, numbers and _">
        <input autoFocus value={name} placeholder="order_status" onChange={(e) => setName(e.target.value.toLowerCase().replace(/\s+/g, '_'))} />
      </Field>
      <Field label="Values" hint="one per line (or separated by commas), in the order they should appear">
        <textarea rows={6} value={values} placeholder={'pending\npaid\nshipped'} onChange={(e) => setValues(e.target.value)} />
      </Field>
      {list.length > 0 && <p className="muted small">{list.length} value{list.length > 1 ? 's' : ''}: {list.join(' · ')}</p>}
      <ErrorBox error={error} />
    </Modal>
  );
}
