import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ENV_EVENT, api, enc, show } from '../api';
import { Badge, Empty, ErrorBox, Field, Modal, Skeleton, plural } from '../ui/kit';
import { inProduction, productionNote } from '../ui/projects';
import { confirm, toast } from '../ui/feedback';
import { ListPane, Split, showDetail, usePhone, useStored } from '../ui/layout';
import { hashParts } from '../ui/palette';
import {
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconDrag,
  IconEdit,
  IconKey,
  IconLink,
  IconLive,
  IconLock,
  IconMore,
  IconDownload,
  IconPlus,
  IconRefresh,
  IconReset,
  IconSearch,
  IconSidebar,
  IconSort,
  IconTables,
  IconTrash,
  IconUnlock,
} from '../ui/icons';

interface TableItem {
  name: string;
  rls: boolean;
  realtime?: boolean;
  estimate: number;
  policies: number;
}
interface Column {
  name: string;
  type: string;
  nullable: boolean;
  default: string | null;
  is_identity: boolean;
  is_generated?: boolean; // worked out by the database: never written
  is_pk: boolean;
  unique?: boolean;
  enum_values?: string[] | null;
}
interface Policy {
  name: string;
  command: string;
  roles: string[] | string;
  using: string | null;
  with_check: string | null;
}
interface ForeignKey {
  name: string;
  column: string;
  table: string;
  refColumn: string;
  onDelete: string;
}
interface TableDetail {
  name: string;
  columns: Column[];
  rls: boolean;
  realtime: boolean;
  hasPrimaryKey: boolean;
  description: string;
  foreignKeys: ForeignKey[];
  policies: Policy[];
}
type Row = Record<string, unknown>;

/** Column types offered in the designer, grouped. key = what the server accepts; hint = plain words. */
const TYPE_GROUPS: { group: string; types: { key: string; hint: string }[] }[] = [
  { group: 'Text', types: [{ key: 'text', hint: 'any text' }, { key: 'varchar', hint: 'text (same as text)' }] },
  {
    group: 'Numbers',
    types: [
      { key: 'int8', hint: 'whole number' },
      { key: 'int4', hint: 'whole number, smaller range' },
      { key: 'int2', hint: 'small whole number' },
      { key: 'numeric', hint: 'exact decimal — money, prices' },
      { key: 'float8', hint: 'decimal, approximate' },
      { key: 'float4', hint: 'decimal, less precise' },
    ],
  },
  { group: 'Yes / no', types: [{ key: 'bool', hint: 'true or false' }] },
  {
    group: 'Date & time',
    types: [
      { key: 'timestamptz', hint: 'date + time, with time zone' },
      { key: 'timestamp', hint: 'date + time, no time zone' },
      { key: 'date', hint: 'a day' },
      { key: 'time', hint: 'time of day' },
      { key: 'timetz', hint: 'time of day, with time zone' },
      { key: 'interval', hint: 'a length of time — 2 hours, 3 days' },
    ],
  },
  { group: 'IDs', types: [{ key: 'uuid', hint: 'unique ID, e.g. a user id' }] },
  { group: 'JSON', types: [{ key: 'jsonb', hint: 'structured data (recommended)' }, { key: 'json', hint: 'structured data, kept as typed' }] },
  {
    group: 'Lists',
    types: [
      { key: 'text[]', hint: 'list of text — tags' },
      { key: 'int8[]', hint: 'list of whole numbers' },
      { key: 'int4[]', hint: 'list of whole numbers, smaller' },
      { key: 'numeric[]', hint: 'list of decimals' },
      { key: 'uuid[]', hint: 'list of IDs' },
      { key: 'bool[]', hint: 'list of true / false' },
      { key: 'jsonb[]', hint: 'list of JSON values' },
    ],
  },
  { group: 'Other', types: [{ key: 'bytea', hint: 'raw bytes' }, { key: 'inet', hint: 'IP address' }] },
];
const TYPE_KEYS = new Set(TYPE_GROUPS.flatMap((g) => g.types.map((t) => t.key)));

// The project's enums (Database page), offered as column types. Loaded once per page visit.
type EnumInfo = { name: string; values: string[] };
let enumCache: Promise<EnumInfo[]> | null = null;
export const reloadEnums = () => (enumCache = null);
window.addEventListener(ENV_EVENT, reloadEnums); // another environment has other enums
function useEnums(): EnumInfo[] {
  const [list, setList] = useState<EnumInfo[]>([]);
  useEffect(() => {
    enumCache ??= api.get<{ enums: EnumInfo[] }>('/api/enums').then((d) => d.enums).catch(() => []);
    void enumCache.then(setList);
  }, []);
  return list;
}

/**
 * Type picker: the button shows the type name; the panel lists every type in groups with a plain-words
 * hint, and you can type to filter (↑ ↓ Enter). Shows the current type even if it isn't one we offer.
 */
function TypeSelect(props: { value: string; onChange: (v: string) => void; disabled?: boolean; only?: string[] }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [hi, setHi] = useState(0);
  const [pos, setPos] = useState<{ left: number; top: number; up: boolean }>({ left: 0, top: 0, up: false });
  const btn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const enums = useEnums();
  const all = [
    ...TYPE_GROUPS,
    ...(enums.length && !props.only
      ? [{ group: 'Your lists (Database → Enums)', types: enums.map((e) => ({ key: e.name, hint: `one of: ${e.values.join(', ')}`.slice(0, 80) })) }]
      : []),
  ];
  const hint = all.flatMap((g) => g.types).find((t) => t.key === props.value)?.hint;
  const needle = q.trim().toLowerCase();
  const groups = all.map((g) => ({
    group: g.group,
    types: g.types.filter(
      (t) => (!props.only || props.only.includes(t.key)) && (!needle || `${t.key} ${t.hint} ${g.group}`.toLowerCase().includes(needle)),
    ),
  })).filter((g) => g.types.length);
  const flat = groups.flatMap((g) => g.types);

  const show = () => {
    const r = btn.current!.getBoundingClientRect();
    const up = window.innerHeight - r.bottom < 340 && r.top > 340;
    setPos({ left: Math.min(r.left, window.innerWidth - 370), top: up ? r.top - 6 : r.bottom + 6, up });
    setQ('');
    setHi(Math.max(0, flat.findIndex((t) => t.key === props.value)));
    setOpen(true);
  };
  const pick = (k: string) => {
    setOpen(false);
    if (k !== props.value) props.onChange(k);
    btn.current?.focus();
  };
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (!panel.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false);
    };
    const close = () => setOpen(false);
    window.addEventListener('mousedown', down);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('mousedown', down);
      window.removeEventListener('resize', close);
    };
  }, [open]);
  useEffect(() => {
    panel.current?.querySelector('.tp-item.hi')?.scrollIntoView({ block: 'nearest' });
  }, [hi, open]);

  return (
    <>
      <button
        type="button"
        ref={btn}
        className="type-btn"
        disabled={props.disabled}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={hint ? `${props.value} — ${hint}` : props.value}
        onClick={() => (open ? setOpen(false) : show())}
      >
        <span className="mono">{props.value}</span>
        <IconChevronDown size={12} className="type-btn-arrow" />
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            className={`type-panel ${pos.up ? 'up' : ''}`}
            style={{ left: pos.left, top: pos.top }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setOpen(false);
                btn.current?.focus();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHi((h) => Math.min(flat.length - 1, h + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHi((h) => Math.max(0, h - 1));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                e.stopPropagation();
                if (flat[hi]) pick(flat[hi]!.key);
              }
            }}
          >
            <div className="tp-search">
              <IconSearch size={14} />
              <input
                autoFocus
                value={q}
                placeholder="Find a type — number, date, list…"
                onChange={(e) => {
                  setQ(e.target.value);
                  setHi(0);
                }}
              />
            </div>
            <div className="tp-list" role="listbox">
              {groups.map((g) => (
                <div key={g.group}>
                  <div className="tp-group">{g.group}</div>
                  {g.types.map((t) => {
                    const i = flat.indexOf(t);
                    return (
                      <button
                        type="button"
                        key={t.key}
                        role="option"
                        aria-selected={t.key === props.value}
                        className={`tp-item ${i === hi ? 'hi' : ''} ${t.key === props.value ? 'on' : ''}`}
                        onMouseEnter={() => setHi(i)}
                        onClick={() => pick(t.key)}
                      >
                        <span className="mono tp-key">{t.key}</span>
                        <span className="tp-hint">{t.hint}</span>
                        {t.key === props.value && <IconCheck size={13} />}
                      </button>
                    );
                  })}
                </div>
              ))}
              {!flat.length && <div className="tp-none muted small">No type matches “{q}”.</div>}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

const ACCESS: { id: string; title: string; text: string }[] = [
  { id: 'private', title: 'Private', text: 'Only your server (service key) can access. Safest default.' },
  { id: 'owner_all', title: 'Owner only', text: 'Each signed-in user sees and edits only their own rows.' },
  { id: 'authenticated_read', title: 'Signed-in users can read', text: 'Any signed-in user can read all rows. No writes.' },
  { id: 'authenticated_write', title: 'Signed-in users can read & write ⚠', text: '⚠ Careful: anyone who signs up can read, change and delete ALL rows, including other users\' rows. Use only for data every user may edit; for personal data choose "Owner only".' },
  { id: 'public_read', title: 'Public read', text: 'Anyone (even signed out) can read. Good for catalogs, menus.' },
];

const REQUIRE_MFA = {
  id: 'require_mfa',
  title: 'Require 2-step verification (extra lock)',
  text: 'Adds on top of other rules: users who turned on 2-step verification must pass it before accessing this table.',
};

const isMac = typeof navigator !== 'undefined' && /Mac/.test(navigator.platform);
const ALT = isMac ? '⌥' : 'Alt+';

// ======================================================================== page: list + workbench
export function Tables() {
  const [tables, setTables] = useState<TableItem[] | null>(null);
  const [tabs, setTabs] = useStored<string[]>('tables:tabs', []);
  const [active, setActive] = useStored<string | null>('tables:active', null);
  const [listOpen, setListOpen] = useStored<boolean>('tables:list', true);
  const phone = usePhone();
  const [filter, setFilter] = useState('');
  const [designer, setDesigner] = useState<{ mode: 'new' } | { mode: 'edit'; name: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await api.get<{ tables: TableItem[] }>('/api/tables');
      setTables(d.tables);
      return d.tables;
    } catch (e) {
      setError((e as Error).message);
      return null;
    }
  }, []);

  // Tabs that point at tables which no longer exist are closed.
  useEffect(() => {
    if (!tables) return;
    const names = new Set(tables.map((t) => t.name));
    const kept = tabs.filter((t) => names.has(t));
    if (kept.length !== tabs.length) setTabs(kept);
    if (active && !names.has(active)) setActive(kept.at(-1) ?? null);
    if (!active && kept.length) setActive(kept[0]!);
    if (!kept.length) showDetail(false);
  }, [tables]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    void load();
  }, [load]);

  const open = useCallback(
    (name: string) => {
      setTabs(tabs.includes(name) ? tabs : [...tabs, name]);
      setActive(name);
      showDetail(true);
    },
    [tabs, setTabs, setActive],
  );
  const close = useCallback(
    (name: string) => {
      const i = tabs.indexOf(name);
      const next = tabs.filter((t) => t !== name);
      setTabs(next);
      if (active === name) {
        setActive(next[Math.min(i, next.length - 1)] ?? null);
        showDetail(false); // phones: back to the list, not on to another table
      }
    },
    [tabs, active, setTabs, setActive],
  );

  // follow links like #tables/<name> (command palette), then tidy the address
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    const follow = () => {
      const [p, name] = hashParts();
      if (p !== 'tables' || !name) return;
      if (name === '+new') setDesigner({ mode: 'new' });
      else openRef.current(name);
      history.replaceState(null, '', '#tables');
    };
    follow();
    window.addEventListener('hashchange', follow);
    return () => window.removeEventListener('hashchange', follow);
  }, []);

  // Keyboard: Alt+W close tab · Alt+[ / Alt+] previous / next tab · Alt+N new table
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if (document.querySelector('.modal-bg')) return;
      if (e.code === 'KeyW' && active) {
        e.preventDefault();
        close(active);
      } else if ((e.code === 'BracketLeft' || e.code === 'BracketRight') && tabs.length > 1) {
        e.preventDefault();
        const i = tabs.indexOf(active ?? '');
        const n = (i + (e.code === 'BracketRight' ? 1 : -1) + tabs.length) % tabs.length;
        setActive(tabs[n]!);
      } else if (e.code === 'KeyN') {
        e.preventDefault();
        setDesigner({ mode: 'new' });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tabs, active, close, setActive]);

  const shown = (tables ?? []).filter((t) => t.name.includes(filter.trim().toLowerCase()));
  const info = (n: string) => tables?.find((t) => t.name === n);

  return (
    <Split>
      {(listOpen || phone) && (
        <ListPane id="tables">
          <div className="list-head">
            <span className="list-title">Tables</span>
            <button className="btn primary small" onClick={() => setDesigner({ mode: 'new' })} title={`New table  (${ALT}N)`}>
              <IconPlus size={14} /> New
            </button>
          </div>
          <div className="list-search">
            <IconSearch size={14} />
            <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find a table" aria-label="Find a table" />
          </div>
          <ErrorBox error={error} />
          {!tables && <Skeleton lines={5} />}
          {tables && tables.length === 0 && <p className="muted small pad">No tables yet.</p>}
          {shown.map((t) => (
            <button key={t.name} className={`list-item ${active === t.name ? 'active' : ''}`} onClick={() => open(t.name)}>
              <span className="list-item-name">
                <IconTables size={14} className="list-ico" />
                <span dir="auto">{t.name}</span>
                {t.realtime && <IconLive size={13} className="live-mark" aria-label="Realtime on" />}
              </span>
              {!t.rls ? <Badge tone="bad">RLS off</Badge> : t.policies === 0 ? <Badge tone="muted">private</Badge> : null}
            </button>
          ))}
        </ListPane>
      )}
      <section className="workbench" aria-label="Open tables">
        {active && info(active) ? (
          <TableView
            key={active}
            name={active}
            listOpen={listOpen}
            onToggleList={() => setListOpen(!listOpen)}
            onEdit={() => setDesigner({ mode: 'edit', name: active })}
            onChanged={load}
            onDeleted={async () => {
              close(active);
              await load();
            }}
            sheets={
              <SheetTabs
                tabs={tabs}
                active={active}
                onPick={setActive}
                onClose={close}
                onNew={() => setDesigner({ mode: 'new' })}
                info={info}
              />
            }
          />
        ) : (
          <>
            <div className="wb-empty">
              {!listOpen && (
                <button className="icon-btn wb-list-toggle" onClick={() => setListOpen(true)} title="Show the table list">
                  <IconSidebar size={17} />
                </button>
              )}
              {tables && tables.length === 0 ? (
                <Empty
                  icon={<IconTables size={26} />}
                  title="Create your first table"
                  action={
                    <button className="btn primary" onClick={() => setDesigner({ mode: 'new' })}>
                      <IconPlus size={14} /> New table
                    </button>
                  }
                >
                  <p className="muted">Tables hold your app's data. Access rules are on from the start, so nothing is public until you say so.</p>
                </Empty>
              ) : (
                <Empty icon={<IconTables size={26} />} title="Open a table">
                  <p className="muted">Pick one from the list. Open tables stay as tabs along the bottom, like sheets.</p>
                </Empty>
              )}
            </div>
            {tabs.length > 0 && (
              <SheetTabs tabs={tabs} active={active} onPick={setActive} onClose={close} onNew={() => setDesigner({ mode: 'new' })} info={info} />
            )}
          </>
        )}
      </section>
      {designer && (
        <TableDesigner
          editName={designer.mode === 'edit' ? designer.name : null}
          tables={tables ?? []}
          onClose={() => setDesigner(null)}
          onSaved={async (name, oldName) => {
            setDesigner(null);
            await load();
            if (oldName && oldName !== name) {
              setTabs(tabs.map((t) => (t === oldName ? name : t)));
              setActive(name);
            } else open(name);
          }}
        />
      )}
    </Split>
  );
}

// ======================================================================== sheet tabs (bottom, like a spreadsheet)
function SheetTabs(props: {
  tabs: string[];
  active: string | null;
  onPick: (n: string) => void;
  onClose: (n: string) => void;
  onNew: () => void;
  info: (n: string) => TableItem | undefined;
  right?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector('.sheet.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [props.active]);
  return (
    <div className="sheetbar">
      <div className="sheets" ref={ref} role="tablist" aria-label="Open tables">
        {props.tabs.map((t) => {
          const i = props.info(t);
          return (
            <div
              key={t}
              role="tab"
              tabIndex={0}
              aria-selected={props.active === t}
              className={`sheet ${props.active === t ? 'active' : ''}`}
              onClick={() => props.onPick(t)}
              onKeyDown={(e) => e.key === 'Enter' && props.onPick(t)}
              onAuxClick={(e) => e.button === 1 && props.onClose(t)}
              title={`${t}  ·  ${ALT}W closes · ${ALT}[ ${ALT}] switch`}
            >
              {i && !i.rls ? <IconUnlock size={13} className="sheet-ico bad" /> : <IconTables size={13} className="sheet-ico" />}
              <span dir="auto">{t}</span>
              <button
                className="sheet-x"
                aria-label={`Close ${t}`}
                onClick={(e) => {
                  e.stopPropagation();
                  props.onClose(t);
                }}
              >
                <IconClose size={12} />
              </button>
            </div>
          );
        })}
        <button className="sheet-add" onClick={props.onNew} title={`New table  (${ALT}N)`} aria-label="New table">
          <IconPlus size={14} />
        </button>
      </div>
      {props.right && <div className="sheetbar-right">{props.right}</div>}
    </div>
  );
}

// ======================================================================== one table
type View = 'data' | 'columns' | 'rules';
interface Pager {
  total: number;
  page: number;
  pages: number;
  from: number;
  to: number;
}

function TableView(props: {
  name: string;
  listOpen: boolean;
  onToggleList: () => void;
  onEdit: () => void;
  onChanged: () => void;
  onDeleted: () => void;
  sheets: ReactNode;
}) {
  const { name } = props;
  const [view, setView] = useStored<View>(`view:${name}`, 'data');
  const [detail, setDetail] = useState<TableDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [menu, setMenu] = useState(false);
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [sort, setSort] = useStored<{ col: string; dir: 'asc' | 'desc' } | null>(`sort:${name}`, null);
  const [pager, setPager] = useState<Pager | null>(null);
  const [page, setPage] = useState(1);
  const [reloadKey, setReloadKey] = useState(0);
  const [widthsReset, setWidthsReset] = useState(0);
  const [sortOpen, setSortOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      setDetail(await api.get<TableDetail>(`/api/tables/${enc(name)}`));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [name]);
  useEffect(() => {
    void load();
  }, [load]);

  // search after a short pause in typing
  useEffect(() => {
    const t = setTimeout(() => {
      setQuery(q);
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [q]);

  const reload = async () => {
    await load();
    props.onChanged();
  };
  const refresh = () => {
    void load();
    setReloadKey((k) => k + 1);
  };

  const rules = detail?.policies.length ?? 0;
  const security = !detail ? null : !detail.rls ? (
    <button className="tb-btn bad" onClick={() => setView('rules')} title="Row-level security is OFF: every signed-in user can read and change all rows">
      <IconUnlock size={15} /> RLS off
    </button>
  ) : (
    <button className={`tb-btn ${view === 'rules' ? 'on' : ''}`} onClick={() => setView('rules')} title="Access rules decide who can see or change rows">
      <IconLock size={15} /> {rules ? `${rules} rule${rules > 1 ? 's' : ''}` : 'Private'}
    </button>
  );

  return (
    <div className="tv">
      <div className="tv-toolbar">
        <button className="icon-btn" onClick={props.onToggleList} title={props.listOpen ? 'Hide the table list' : 'Show the table list'} aria-label="Toggle the table list">
          <IconSidebar size={17} />
        </button>
        <div className="tv-title">
          <strong dir="auto">{name}</strong>
          {detail?.description && (
            <span className="muted small tv-desc" dir="auto" title={detail.description}>
              {detail.description}
            </span>
          )}
        </div>
        <div className="seg" role="tablist" aria-label="View">
          {(['data', 'columns', 'rules'] as const).map((v) => (
            <button key={v} role="tab" aria-selected={view === v} className={view === v ? 'active' : ''} onClick={() => setView(v)}>
              {v === 'data' ? 'Data' : v === 'columns' ? 'Columns' : 'Access rules'}
            </button>
          ))}
        </div>
        <span className="spacer" />
        {view === 'data' && (
          <>
            <div className="tb-search">
              <IconSearch size={15} />
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search rows" aria-label="Search rows" dir="auto" />
              {q && (
                <button className="icon-btn" onClick={() => setQ('')} aria-label="Clear search">
                  <IconClose size={13} />
                </button>
              )}
            </div>
            <div className="tb-pop">
              <button className={`tb-btn ${sort ? 'on' : ''}`} onClick={() => setSortOpen(!sortOpen)} aria-expanded={sortOpen}>
                <IconSort size={15} /> {sort ? `${sort.col} ${sort.dir === 'asc' ? '↑' : '↓'}` : 'Sort'}
              </button>
              {sortOpen && detail && (
                <Popover onClose={() => setSortOpen(false)}>
                  <div className="pop-title">Sort rows by</div>
                  {detail.columns.map((c) => (
                    <div key={c.name} className="pop-row">
                      <span dir="auto">{c.name}</span>
                      <span className="spacer" />
                      {(['asc', 'desc'] as const).map((d) => (
                        <button
                          key={d}
                          className={`chip ${sort?.col === c.name && sort.dir === d ? 'on' : ''}`}
                          onClick={() => {
                            setSort({ col: c.name, dir: d });
                            setSortOpen(false);
                          }}
                        >
                          {d === 'asc' ? 'A→Z ↑' : 'Z→A ↓'}
                        </button>
                      ))}
                    </div>
                  ))}
                  {sort && (
                    <button
                      className="btn ghost small"
                      onClick={() => {
                        setSort(null);
                        setSortOpen(false);
                      }}
                    >
                      Clear sorting
                    </button>
                  )}
                </Popover>
              )}
            </div>
          </>
        )}
        {security}
        {detail && (
          <label className="switch" title={detail.hasPrimaryKey ? 'Send row changes to apps live (only to users the access rules let read the row)' : 'Needs a primary key'}>
            <input
              type="checkbox"
              checked={detail.realtime}
              disabled={!detail.hasPrimaryKey && !detail.realtime}
              onChange={async (e) => {
                const enabled = e.currentTarget.checked;
                try {
                  await api.post(`/api/tables/${enc(name)}/realtime`, { enabled });
                  toast(enabled ? 'Realtime is on for this table.' : 'Realtime is off for this table.');
                  await reload();
                } catch (err) {
                  setError((err as Error).message);
                }
              }}
            />
            <span className="switch-track" aria-hidden="true" />
            Realtime
          </label>
        )}
        <button className="icon-btn" onClick={refresh} title="Refresh" aria-label="Refresh">
          <IconRefresh size={16} />
        </button>
        <div className="tb-pop">
          <button className="icon-btn" onClick={() => setMenu(!menu)} aria-label="More" aria-expanded={menu}>
            <IconMore size={17} />
          </button>
          {menu && (
            <Popover onClose={() => setMenu(false)} align="right">
              <button className="pop-item" onClick={() => (setMenu(false), props.onEdit())}>
                <IconEdit size={15} /> Edit table…
              </button>
              <button
                className="pop-item"
                onClick={() => {
                  setMenu(false);
                  setWidthsReset((n) => n + 1);
                }}
              >
                <IconReset size={15} /> Reset column widths
              </button>
              <button
                className="pop-item"
                title="Downloads the rows that match the current search and sort (up to 100,000)"
                onClick={() => {
                  setMenu(false);
                  const p = new URLSearchParams();
                  if (query) p.set('q', query);
                  if (sort) {
                    p.set('orderBy', sort.col);
                    p.set('dir', sort.dir);
                  }
                  const a = document.createElement('a');
                  a.href = `/api/tables/${enc(name)}/export?${p}`;
                  a.rel = 'noopener';
                  document.body.appendChild(a);
                  a.click();
                  a.remove();
                }}
              >
                <IconDownload size={15} /> Download CSV
              </button>
              <div className="pop-sep" />
              <button className="pop-item danger" onClick={() => (setMenu(false), setDeleting(true))}>
                <IconTrash size={15} /> Delete table…
              </button>
            </Popover>
          )}
        </div>
      </div>
      <ErrorBox error={error} />
      <div className={`tv-body ${view === 'data' ? 'flush' : ''}`}>
        {!detail && <div className="pad"><Skeleton lines={8} height={18} /></div>}
        {detail && view === 'data' && (
          <DataGrid
            key={`${reloadKey}`}
            table={name}
            columns={detail.columns}
            links={detail.foreignKeys}
            q={query}
            sort={sort}
            onSort={setSort}
            page={page}
            onPager={setPager}
            widthsReset={widthsReset}
          />
        )}
        {detail && view === 'columns' && <Structure detail={detail} onEdit={props.onEdit} onChanged={reload} />}
        {detail && view === 'rules' && <Security detail={detail} onChanged={reload} />}
      </div>
      <div className="tv-foot">
        {props.sheets}
        {view === 'data' && pager && (
          <div className="pager">
            <span className="muted small">
              {pager.total === 0 ? 'No rows' : `${pager.from}–${pager.to} of ${pager.total.toLocaleString()}`}
              {query ? ' found' : ''}
            </span>
            <button className="icon-btn" disabled={page <= 1} onClick={() => setPage(page - 1)} aria-label="Previous page">
              <IconChevronLeft size={15} />
            </button>
            <button className="icon-btn" disabled={page >= pager.pages} onClick={() => setPage(page + 1)} aria-label="Next page">
              <IconChevronRight size={15} />
            </button>
          </div>
        )}
      </div>
      {deleting && <DeleteTable name={name} onClose={() => setDeleting(false)} onDeleted={props.onDeleted} />}
    </div>
  );
}

/**
 * A small menu under its button. Drawn on top of everything (fixed position, outside any scrolling
 * or clipped area) and kept inside the window, so it never hides behind other panes.
 */
function Popover({ children, onClose, align }: { children: ReactNode; onClose: () => void; align?: 'right' }) {
  const anchor = useRef<HTMLSpanElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const owner = anchor.current?.parentElement;
    const panel = ref.current;
    if (!owner || !panel) return;
    const r = owner.getBoundingClientRect();
    const w = panel.offsetWidth;
    const h = panel.offsetHeight;
    let left = align === 'right' ? r.right - w : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8 && r.top - h - 6 > 8) top = r.top - h - 6;
    setPos({ left, top });
  }, [align]);
  useEffect(() => {
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !anchor.current?.parentElement?.contains(t)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('mousedown', down);
    window.addEventListener('keydown', key);
    window.addEventListener('resize', onClose);
    return () => {
      window.removeEventListener('mousedown', down);
      window.removeEventListener('keydown', key);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);
  return (
    <>
      <span ref={anchor} hidden />
      {createPortal(
        <div className="popover floating" ref={ref} style={pos ? { left: pos.left, top: pos.top } : { visibility: 'hidden', left: 0, top: 0 }}>
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}

// ======================================================================== data grid
const GUTTER = 68; // tick box + row number
const EDGE = 6; // px from a cell's right edge where dragging resizes the column

/** Starting width by column type (then the user can drag). */
function defaultWidth(c: Column): number {
  const t = c.type.toLowerCase();
  if (t === 'boolean') return 100;
  if (/int|numeric|real|double|decimal|serial/.test(t)) return 120;
  if (t === 'uuid') return 300;
  if (/timestamp/.test(t)) return 220;
  if (/^date$|^time/.test(t)) return 130;
  if (/json/.test(t)) return 260;
  return Math.max(150, Math.min(260, c.name.length * 9 + 70));
}

const TYPE_SHORT: Record<string, string> = {
  'timestamp with time zone': 'timestamptz',
  'timestamp without time zone': 'timestamp',
  'character varying': 'varchar',
  'double precision': 'float8',
  'time with time zone': 'timetz',
  'time without time zone': 'time',
  integer: 'int4',
  bigint: 'int8',
  smallint: 'int2',
  real: 'float4',
  boolean: 'bool',
};
const shortType = (t: string): string => {
  if (t.endsWith('[]')) return `${shortType(t.slice(0, -2))}[]`;
  return TYPE_SHORT[t] ?? t;
};

function cellClass(v: unknown, c: Column): string {
  if (v === null || v === undefined) return 'null';
  const t = c.type.toLowerCase();
  if (/int|numeric|real|double|decimal|serial/.test(t)) return 'num';
  if (typeof v === 'object' || t === 'uuid') return 'mono';
  return '';
}

function cell(v: unknown) {
  if (v === null || v === undefined) return <span className="null-pill">NULL</span>;
  if (v === true) return <span className="bool true">true</span>;
  if (v === false) return <span className="bool false">false</span>;
  return show(v);
}

/** A row on a phone: the first telling value as its title, then its key and a few more values. */
function RowSummary({ row, columns }: { row: Row; columns: Column[] }) {
  const text = (c: Column) => show(row[c.name]).slice(0, 120);
  const filled = columns.filter((c) => row[c.name] !== null && row[c.name] !== undefined && row[c.name] !== '');
  const title = filled.find((c) => !c.is_pk && /char|text/.test(c.type) && !c.type.endsWith('[]')) ?? filled.find((c) => !c.is_pk && c.type !== 'uuid') ?? filled[0];
  const rest = filled.filter((c) => c !== title).slice(0, 3);
  return (
    <span className="row-sum">
      <b dir="auto">{title ? text(title) : 'Empty row'}</b>
      <span className="muted small" dir="auto">
        {rest.map((c) => `${c.name}: ${text(c)}`).join(' · ')}
      </span>
    </span>
  );
}

function DataGrid(props: {
  table: string;
  columns: Column[];
  links: ForeignKey[];
  q: string;
  sort: { col: string; dir: 'asc' | 'desc' } | null;
  onSort: (s: { col: string; dir: 'asc' | 'desc' } | null) => void;
  page: number;
  onPager: (p: Pager) => void;
  widthsReset: number;
}) {
  const { table, columns, q, sort, page } = props;
  const [rows, setRows] = useState<Row[] | null>(null);
  const [pk, setPk] = useState<string[]>([]);
  const phone = usePhone();
  const [editing, setEditing] = useState<Row | 'new' | null>(null);
  const [copying, setCopying] = useState<Row | null>(null); // one row being duplicated: the form opens filled in
  const [picked, setPicked] = useState<ReadonlySet<number>>(new Set()); // ticked rows (places on this page)
  const lastPick = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Click selects a cell and Enter (or F2) edits it in place; double-click or the row number opens the whole row.
  const [sel, setSel] = useState<{ r: number; c: number } | null>(null);
  const [inline, setInline] = useState<{ r: number; c: number; value: string } | null>(null);
  const [savingCell, setSavingCell] = useState(false);
  const [linking, setLinking] = useState<{ row: Row; link: ForeignKey } | null>(null); // choosing a linked row for a cell
  const perPage = 50;

  // Column widths: drag any column's right edge (header or cells); remembered per table in this browser.
  const [widths, setWidths] = useStored<Record<string, number>>(`cols:${table}`, {});
  const [live, setLive] = useState<Record<string, number>>({});
  const [nearEdge, setNearEdge] = useState(false);
  const resizing = useRef(false);
  const widthOf = (c: Column) => live[c.name] ?? widths[c.name] ?? defaultWidth(c);

  useEffect(() => {
    if (props.widthsReset) setWidths({});
  }, [props.widthsReset]); // eslint-disable-line react-hooks/exhaustive-deps

  /** The column whose right edge is under the pointer (index into columns), or -1. */
  const edgeAt = (e: React.PointerEvent): number => {
    const el = (e.target as HTMLElement).closest('td,th') as HTMLTableCellElement | null;
    if (!el || el.classList.contains('gutter')) return -1;
    const r = el.getBoundingClientRect();
    if (e.clientX >= r.right - EDGE && e.clientX <= r.right + 2) return el.cellIndex - 1;
    if (e.clientX <= r.left + 3 && el.cellIndex > 1) return el.cellIndex - 2; // left edge = previous column's right edge
    return -1;
  };
  const onMove = (e: React.PointerEvent) => {
    if (resizing.current) return;
    const near = edgeAt(e) >= 0;
    if (near !== nearEdge) setNearEdge(near);
  };
  const onDown = (e: React.PointerEvent) => {
    const i = edgeAt(e);
    if (i < 0) return;
    const c = columns[i]!;
    e.preventDefault();
    e.stopPropagation();
    resizing.current = true;
    const x0 = e.clientX;
    const w0 = widthOf(c);
    let last = w0;
    const move = (ev: PointerEvent) => {
      last = Math.min(900, Math.max(60, w0 + ev.clientX - x0));
      setLive({ [c.name]: last });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('dragging');
      setWidths({ ...widths, [c.name]: last });
      setLive({});
      setTimeout(() => (resizing.current = false), 0);
    };
    document.body.classList.add('dragging');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
  const onDouble = (e: React.MouseEvent) => {
    const i = edgeAt(e as unknown as React.PointerEvent);
    if (i < 0) return;
    e.stopPropagation();
    const next = { ...widths };
    delete next[columns[i]!.name];
    setWidths(next);
  };

  const startEdit = (r: number, c: number) => {
    if (!pk.length || !rows?.[r]) return;
    const v = rows[r]![columns[c]!.name];
    setSel({ r, c });
    const link = pickable(props.links, columns[c]!.name);
    if (link) return setLinking({ row: rows[r]!, link });
    setInline({ r, c, value: v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v) });
  };
  const commitEdit = async () => {
    if (!inline || savingCell || !rows) return;
    const row = rows[inline.r]!;
    const col = columns[inline.c]!;
    const before = row[col.name];
    const shown = before === null || before === undefined ? '' : typeof before === 'object' ? JSON.stringify(before) : String(before);
    if (inline.value === shown) return setInline(null);
    let value: unknown = inline.value;
    try {
      value = inlineValue(col, inline.value);
    } catch (err) {
      setError((err as Error).message);
      return;
    }
    setSavingCell(true);
    try {
      const key = Object.fromEntries(pk.map((k) => [k, row[k]]));
      await api.patch(`/api/tables/${enc(table)}/rows`, { pk: key, values: { [col.name]: value } });
      setRows((rs) => rs && rs.map((x, i) => (i === inline.r ? { ...x, [col.name]: value } : x)));
      setInline(null);
      setError(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSavingCell(false);
    }
  };
  const saveLink = async (value: string | null) => {
    const { row, link } = linking!;
    await api.patch(`/api/tables/${enc(table)}/rows`, { pk: Object.fromEntries(pk.map((k) => [k, row[k]])), values: { [link.column]: value } });
    setLinking(null);
    void load(); // (a trigger may have changed other columns)
  };
  const onGridKey = (e: React.KeyboardEvent) => {
    if (inline || linking || !sel || !rows) return;
    const move = (dr: number, dc: number) => {
      e.preventDefault();
      setSel({ r: Math.min(rows.length - 1, Math.max(0, sel.r + dr)), c: Math.min(columns.length - 1, Math.max(0, sel.c + dc)) });
    };
    if (e.key === 'Enter' || e.key === 'F2') {
      e.preventDefault();
      startEdit(sel.r, sel.c);
    } else if (e.key === 'ArrowDown') move(1, 0);
    else if (e.key === 'ArrowUp') move(-1, 0);
    else if (e.key === 'ArrowRight' || e.key === 'Tab') move(0, 1);
    else if (e.key === 'ArrowLeft') move(0, -1);
    else if (e.key === 'Escape') setSel(null);
  };

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ page: String(page), perPage: String(perPage) });
      if (q) params.set('q', q);
      if (sort) {
        params.set('orderBy', sort.col);
        params.set('dir', sort.dir);
      }
      const d = await api.get<{ rows: Row[]; total: number; primaryKey: string[] }>(`/api/tables/${enc(table)}/rows?${params}`);
      setRows(d.rows);
      setPk(d.primaryKey);
      setSel(null);
      setInline(null);
      setPicked(new Set());
      lastPick.current = null;
      const pages = Math.max(1, Math.ceil(d.total / perPage));
      props.onPager({ total: d.total, page, pages, from: d.total ? (page - 1) * perPage + 1 : 0, to: (page - 1) * perPage + d.rows.length });
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [table, page, q, sort]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    void load();
  }, [load]);

  // Ticking rows: Shift also ticks everything between this row and the last one ticked
  const pick = (i: number, shift: boolean) => {
    const next = new Set(picked);
    const on = !picked.has(i);
    const from = shift && lastPick.current !== null ? lastPick.current : i;
    for (let k = Math.min(from, i); k <= Math.max(from, i); k++) on ? next.add(k) : next.delete(k);
    lastPick.current = i;
    setPicked(next);
  };
  const pickedRows = () => [...picked].sort((a, b) => a - b).map((i) => rows![i]!);
  const act = async (what: 'delete' | 'duplicate') => {
    const chosen = pickedRows();
    const n = plural(chosen.length, 'row');
    if (what === 'delete' && !(await confirm(`Delete ${n}?`, { detail: `This cannot be undone.${productionNote()}`, confirmLabel: `Delete ${n}` }))) return;
    if (what === 'duplicate' && chosen.length === 1) return setCopying(chosen[0]!);
    setBusy(true);
    try {
      await api.post(`/api/tables/${enc(table)}/rows/${what}`, { pks: chosen.map((r) => Object.fromEntries(pk.map((k) => [k, r[k]]))) });
      toast(`${n} ${what === 'delete' ? 'deleted' : 'duplicated'}.`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const tick = (i: number) => (
    <input
      type="checkbox"
      className="row-tick"
      checked={picked.has(i)}
      aria-label={`Pick row ${(page - 1) * perPage + i + 1}`}
      onClick={(e) => (e.stopPropagation(), pick(i, e.shiftKey))}
      onChange={() => undefined /* onClick knows about Shift */}
    />
  );
  const all = !!rows?.length && picked.size === rows.length;
  const tickAll = (
    <input
      type="checkbox"
      className="row-tick"
      checked={all}
      ref={(el) => void (el && (el.indeterminate = picked.size > 0 && !all))}
      onChange={() => setPicked(new Set(all ? [] : rows!.map((_, i) => i)))}
      aria-label="Pick every row on this page"
      title="Pick every row on this page"
    />
  );

  const headClick = (c: Column) => {
    if (resizing.current) return;
    if (!sort || sort.col !== c.name) props.onSort({ col: c.name, dir: 'asc' });
    else if (sort.dir === 'asc') props.onSort({ col: c.name, dir: 'desc' });
    else props.onSort(null);
  };

  return (
    <>
      <ErrorBox error={error} />
      {(picked.size > 0 || (phone && !!rows)) && (
        <div className={`pick-bar ${picked.size ? 'picking' : ''}`} role="toolbar" aria-label="Picked rows">
          {phone && pk.length > 0 && !!rows?.length && tickAll}
          {picked.size > 0 ? (
            <>
              <strong>{picked.size} selected</strong>
              <span className="spacer" />
              <button className="tb-btn" disabled={busy} onClick={() => void act('duplicate')}>
                <IconCopy size={14} /> Duplicate
              </button>
              <button className="tb-btn bad" disabled={busy} onClick={() => void act('delete')}>
                <IconTrash size={14} /> Delete
              </button>
              <button className="icon-btn" onClick={() => setPicked(new Set())} title="Clear the selection" aria-label="Clear the selection">
                <IconClose size={15} />
              </button>
            </>
          ) : (
            <>
              <span className="muted small">{pk.length ? 'Tap a row to open it' : 'No primary key: read only'}</span>
              <span className="spacer" />
              <button className="tb-btn" onClick={() => setEditing('new')}>
                <IconPlus size={14} /> Row
              </button>
            </>
          )}
        </div>
      )}
      <div className="grid-scroll" tabIndex={-1} onKeyDown={onGridKey}>
        {phone && !!rows?.length && (
          <ul className="row-list">
            {rows.map((r, i) => (
              <li key={i} className={picked.has(i) ? 'picked' : ''}>
                {pk.length > 0 && <label className="row-tick-area">{tick(i)}</label>}
                <button className="row-open" disabled={!pk.length} onClick={() => setEditing(r)}>
                  <RowSummary row={r} columns={columns} />
                  {pk.length > 0 && <IconChevronRight size={16} className="muted" />}
                </button>
              </li>
            ))}
          </ul>
        )}
        {!phone && <table
          className={`grid data-grid ${nearEdge ? 'at-edge' : ''}`}
          style={{ width: GUTTER + columns.reduce((n, c) => n + widthOf(c), 0) }}
          onPointerMove={onMove}
          onPointerLeave={() => setNearEdge(false)}
          onPointerDownCapture={onDown}
          onDoubleClick={onDouble}
        >
          <colgroup>
            <col style={{ width: GUTTER }} />
            {columns.map((c) => (
              <col key={c.name} style={{ width: widthOf(c) }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th className="gutter">
                {pk.length > 0 && !!rows?.length && tickAll}
                <button className="add-row" onClick={() => setEditing('new')} title="Insert a row" aria-label="Insert a row">
                  <IconPlus size={14} />
                </button>
              </th>
              {columns.map((c) => (
                <th
                  key={c.name}
                  title={`${c.name} · ${c.type}${c.nullable ? '' : ' · required'} — click to sort`}
                  onClick={() => headClick(c)}
                  aria-sort={sort?.col === c.name ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                >
                  <span className="th-line">
                    {c.is_pk && <IconKey size={12} className="pk-icon" />}
                    <span className="th-name" dir="auto">
                      {c.name}
                    </span>
                    <span className="th-type">{shortType(c.type)}</span>
                    {sort?.col === c.name && <span className="th-sort">{sort.dir === 'asc' ? '↑' : '↓'}</span>}
                  </span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows?.map((r, i) => (
              <tr key={i} className={picked.has(i) ? 'picked' : ''}>
                <td
                  className={`gutter ${pk.length ? 'open-row' : ''}`}
                  onClick={() => !resizing.current && pk.length && setEditing(r)}
                  title={pk.length ? 'Open the whole row' : 'This table has no primary key, so rows can only be read here'}
                >
                  {pk.length > 0 && tick(i)}
                  <span className="row-no">{(page - 1) * perPage + i + 1}</span>
                </td>
                {columns.map((c, j) => {
                  const isSel = sel?.r === i && sel.c === j;
                  if (inline && inline.r === i && inline.c === j)
                    return (
                      <td key={c.name} className="cell-edit">
                        {c.type === 'boolean' || c.enum_values ? (
                          <select
                            autoFocus
                            value={inline.value}
                            onChange={(e) => setInline({ ...inline, value: e.target.value })}
                            onBlur={() => void commitEdit()}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') void commitEdit();
                              if (e.key === 'Escape') setInline(null);
                            }}
                          >
                            {(c.enum_values ?? ['true', 'false']).map((v) => (
                              <option key={v} value={v}>
                                {v}
                              </option>
                            ))}
                            {c.nullable && <option value="">NULL</option>}
                          </select>
                        ) : (
                          <input
                            autoFocus
                            dir="auto"
                            disabled={savingCell}
                            value={inline.value}
                            placeholder={c.nullable ? 'empty = NULL' : ''}
                            onChange={(e) => setInline({ ...inline, value: e.target.value })}
                            onBlur={() => void commitEdit()}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void commitEdit();
                              }
                              if (e.key === 'Escape') {
                                e.preventDefault();
                                setInline(null);
                              }
                            }}
                          />
                        )}
                      </td>
                    );
                  return (
                    <td
                      key={c.name}
                      className={`${cellClass(r[c.name], c)} ${isSel ? 'cell-sel' : ''}`}
                      title={r[c.name] === null ? undefined : show(r[c.name]).slice(0, 500)}
                      dir="auto"
                      onClick={() => !resizing.current && setSel({ r: i, c: j })}
                      onDoubleClick={(e) => {
                        if (resizing.current || edgeAt(e as unknown as React.PointerEvent) >= 0) return;
                        e.stopPropagation();
                        if (pk.length) setEditing(r);
                      }}
                    >
                      {cell(r[c.name])}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>}
        {!rows && (
          <div className="pad">
            <Skeleton lines={8} height={16} />
          </div>
        )}
        {rows && rows.length === 0 && (
          <Empty
            title={q ? 'Nothing matches your search' : 'No rows yet'}
            action={
              !q && (
                <button className="btn small" onClick={() => setEditing('new')}>
                  <IconPlus size={14} /> Insert the first row
                </button>
              )
            }
          >
            {q && <p className="muted small">Try fewer letters, or clear the search.</p>}
          </Empty>
        )}
      </div>
      {(editing || copying) && (
        <RowForm
          key={copying ? 'copy' : 'row'}
          table={table}
          columns={columns}
          links={props.links}
          row={editing === 'new' ? null : editing}
          copyOf={copying}
          primaryKey={pk}
          onDuplicate={(r) => {
            setEditing(null);
            setCopying(r);
          }}
          onClose={() => {
            setEditing(null);
            setCopying(null);
          }}
          onSaved={() => {
            setEditing(null);
            setCopying(null);
            void load();
          }}
        />
      )}
      {linking && (
        <LinkPicker
          table={table}
          link={linking.link}
          current={linking.row[linking.link.column]}
          nullable={!!columns.find((c) => c.name === linking.link.column)?.nullable}
          onPick={saveLink}
          onClose={() => setLinking(null)}
        />
      )}
    </>
  );
}

// ======================================================================== columns (overview of the structure)
function Structure({ detail, onEdit, onChanged }: { detail: TableDetail; onEdit: () => void; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const link = (c: string) => detail.foreignKeys.find((f) => f.column === c);
  async function drop(col: string) {
    if (!(await confirm(`Delete column "${col}" and all its data?`, { detail: productionNote().trim() || undefined, confirmLabel: 'Delete column' }))) return;
    try {
      await api.del(`/api/tables/${enc(detail.name)}/columns/${enc(col)}`);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <div className="pad-l">
      <div className="toolbar">
        <span className="muted small">
          {detail.columns.length} columns{detail.foreignKeys.length ? ` · ${detail.foreignKeys.length} link(s) to other tables` : ''}
        </span>
        <span className="spacer" />
        <button className="btn small" onClick={onEdit}>
          <IconEdit size={14} /> Edit columns
        </button>
      </div>
      <ErrorBox error={error} />
      <table className="grid cols-grid">
        <thead>
          <tr>
            <th>Name</th>
            <th>Type</th>
            <th>Default</th>
            <th>Required</th>
            <th>Unique</th>
            <th>Links to</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {detail.columns.map((c) => {
            const l = link(c.name);
            return (
              <tr key={c.name}>
                <td>
                  <span className="th-line">
                    {c.is_pk && <IconKey size={12} className="pk-icon" />}
                    <span dir="auto">{c.name}</span>
                  </span>
                </td>
                <td className="muted mono">{shortType(c.type)}</td>
                <td className="muted mono">{c.is_identity ? 'numbers itself' : (c.default ?? '')}</td>
                <td>{c.nullable ? '' : <IconCheck size={14} />}</td>
                <td>{c.unique || c.is_pk ? <IconCheck size={14} /> : ''}</td>
                <td className="muted">
                  {l && (
                    <span className="th-line">
                      <IconLink size={13} /> {l.table}.{l.refColumn}
                    </span>
                  )}
                </td>
                <td className="right">
                  {!c.is_pk && (
                    <button className="icon-btn danger" onClick={() => drop(c.name)} title={`Delete column ${c.name}`} aria-label={`Delete column ${c.name}`}>
                      <IconTrash size={15} />
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ======================================================================== create / edit table (one popup, in sections)
type DefaultKind = 'none' | 'now' | 'uuid' | 'auth_uid' | 'value' | 'custom';
interface DCol {
  key: string;
  orig: Column | null; // null = new column
  name: string;
  type: string; // designer type key (int8, text, text[] …)
  def: { kind: DefaultKind; value: string };
  required: boolean;
  unique: boolean;
  removed: boolean;
  locked?: 'id' | 'created_at' | 'user_id'; // added for you on a new table
}
interface DLink {
  key: string;
  orig: ForeignKey | null;
  column: string; // the designer column key
  table: string;
  refColumn: string;
  onDelete: string;
  removed: boolean;
}

let seq = 0;
const nextKey = () => `k${++seq}`;

function parseDefault(d: string | null): { kind: DefaultKind; value: string } {
  if (!d) return { kind: 'none', value: '' };
  if (/^now\(\)$/i.test(d)) return { kind: 'now', value: '' };
  if (/^gen_random_uuid\(\)$/i.test(d)) return { kind: 'uuid', value: '' };
  if (/^auth\.uid\(\)$/i.test(d)) return { kind: 'auth_uid', value: '' };
  const lit = /^'((?:[^']|'')*)'::[\w\s]+$/.exec(d);
  if (lit) return { kind: 'value', value: lit[1]!.replace(/''/g, "'") };
  if (/^-?\d+(\.\d+)?$/.test(d) || /^(true|false)$/.test(d)) return { kind: 'value', value: d };
  return { kind: 'custom', value: d };
}
/** Whether a default still makes sense after a type change. */
const fitsDefault = (d: { kind: DefaultKind; value: string }, type: string) =>
  d.kind === 'none' || d.kind === 'custom' || d.kind === 'value' ||
  (d.kind === 'now' && /^(timestamptz|timestamp|date|time|timetz)$/.test(type)) ||
  ((d.kind === 'uuid' || d.kind === 'auth_uid') && type === 'uuid');
const sameDefault = (a: DCol['def'], b: DCol['def']) => a.kind === b.kind && (a.kind !== 'value' || a.value === b.value);
/** Postgres type name (format_type) → designer key: "bigint[]" → "int8[]", "real" → "float4". */
const typeKey = (t: string) => {
  const arr = t.endsWith('[]');
  const base = arr ? t.slice(0, -2) : t;
  const s = shortType(base);
  return arr ? `${s}[]` : s;
};

function TableDesigner(props: {
  editName: string | null;
  tables: TableItem[];
  onClose: () => void;
  onSaved: (name: string, oldName?: string) => void;
}) {
  const editing = props.editName !== null;
  const [orig, setOrig] = useState<TableDetail | null>(null);
  const [name, setName] = useState(props.editName ?? '');
  const [description, setDescription] = useState('');
  const [access, setAccess] = useState('private');
  const [realtime, setRealtime] = useState(false);
  const [idType, setIdType] = useState<'int8' | 'uuid'>('int8');
  const [cols, setCols] = useState<DCol[]>(() =>
    editing
      ? []
      : [
          { key: nextKey(), orig: null, name: 'id', type: 'int8', def: { kind: 'none', value: '' }, required: true, unique: true, removed: false, locked: 'id' },
          { key: nextKey(), orig: null, name: 'created_at', type: 'timestamptz', def: { kind: 'now', value: '' }, required: true, unique: false, removed: false, locked: 'created_at' },
          { key: nextKey(), orig: null, name: '', type: 'text', def: { kind: 'none', value: '' }, required: false, unique: false, removed: false },
        ],
  );
  const [links, setLinks] = useState<DLink[]>([]);
  const [targets, setTargets] = useState<Record<string, Column[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dragKey = useRef<string | null>(null);

  // Editing: start from the table as it is.
  useEffect(() => {
    if (!props.editName) return;
    api
      .get<TableDetail>(`/api/tables/${enc(props.editName)}`)
      .then((d) => {
        setOrig(d);
        setDescription(d.description ?? '');
        setRealtime(d.realtime);
        const dc: DCol[] = d.columns.map((c) => ({
          key: nextKey(),
          orig: c,
          name: c.name,
          type: typeKey(c.type),
          def: c.is_identity ? { kind: 'custom', value: 'numbers itself' } : parseDefault(c.default),
          required: !c.nullable,
          unique: !!c.unique,
          removed: false,
        }));
        setCols(dc);
        setLinks(
          d.foreignKeys.map((f) => ({
            key: nextKey(),
            orig: f,
            column: dc.find((c) => c.name === f.column)?.key ?? '',
            table: f.table,
            refColumn: f.refColumn,
            onDelete: f.onDelete,
            removed: false,
          })),
        );
      })
      .catch((e) => setError((e as Error).message));
  }, [props.editName]);

  // Owner-only access needs the user_id column: add it as a locked row.
  useEffect(() => {
    if (editing) return;
    const has = cols.some((c) => c.locked === 'user_id');
    if (access === 'owner_all' && !has) {
      setCols((cs) => {
        const at = cs.findIndex((c) => c.locked === 'created_at');
        const row: DCol = { key: nextKey(), orig: null, name: 'user_id', type: 'uuid', def: { kind: 'auth_uid', value: '' }, required: true, unique: false, removed: false, locked: 'user_id' };
        return [...cs.slice(0, at + 1), row, ...cs.slice(at + 1)];
      });
    }
  }, [access]); // eslint-disable-line react-hooks/exhaustive-deps

  // Column lists of tables we link to.
  const needTarget = useCallback(
    (t: string) => {
      if (!t || targets[t]) return;
      if (t === 'auth.users') {
        setTargets((x) => ({ ...x, [t]: [{ name: 'id', type: 'uuid', nullable: false, default: null, is_identity: false, is_pk: true }] }));
        return;
      }
      api
        .get<TableDetail>(`/api/tables/${enc(t)}`)
        .then((d) => setTargets((x) => ({ ...x, [t]: d.columns })))
        .catch(() => undefined);
    },
    [targets],
  );
  useEffect(() => {
    for (const l of links) needTarget(l.table);
  }, [links, needTarget]);

  const set = (key: string, patch: Partial<DCol>) => setCols((cs) => cs.map((c) => (c.key === key ? { ...c, ...patch } : c)));
  const live = cols.filter((c) => !c.removed);

  // ---- save
  async function save() {
    setBusy(true);
    setError(null);
    try {
      if (!editing) {
        const custom = live.filter((c) => !c.locked && c.name.trim());
        const linkFor = (k: string) => links.find((l) => !l.removed && l.column === k);
        await api.post('/api/tables', {
          name,
          description,
          realtime,
          idType: idType === 'uuid' ? 'uuid' : 'bigint',
          withTimestamps: live.some((c) => c.locked === 'created_at'),
          withOwner: live.some((c) => c.locked === 'user_id'),
          access,
          columns: custom.map((c) => {
            const l = linkFor(c.key);
            return {
              name: c.name,
              type: c.type,
              nullable: !c.required,
              unique: c.unique,
              default: c.def.kind === 'custom' ? { kind: 'none' } : c.def,
              references: l ? { table: l.table, column: l.refColumn, onDelete: l.onDelete } : null,
            };
          }),
        });
        toast(`Table ${name} created.`);
        props.onSaved(name);
        return;
      }
      // editing: work out the changes, in a safe order
      const o = orig!;
      const ops: Record<string, unknown>[] = [];
      const nameOf = (k: string) => cols.find((c) => c.key === k)?.name ?? '';
      for (const l of links) if (l.orig && (l.removed || cols.find((c) => c.key === l.column)?.removed)) ops.push({ op: 'drop_fk', name: l.orig.name });
      const dropped = cols.filter((c) => c.orig && c.removed);
      for (const c of dropped) ops.push({ op: 'drop_column', name: c.orig!.name });
      for (const c of cols.filter((c) => c.orig && !c.removed)) {
        if (c.name !== c.orig!.name) ops.push({ op: 'rename_column', from: c.orig!.name, to: c.name });
        if (c.type !== typeKey(c.orig!.type)) ops.push({ op: 'set_type', name: c.name, type: c.type });
        if (c.required !== !c.orig!.nullable) ops.push({ op: 'set_required', name: c.name, required: c.required });
        const was = c.orig!.is_identity ? c.def : parseDefault(c.orig!.default);
        if (!c.orig!.is_identity && !sameDefault(c.def, was) && c.def.kind !== 'custom') ops.push({ op: 'set_default', name: c.name, default: c.def });
        if (!c.orig!.is_pk && c.unique !== !!c.orig!.unique) ops.push({ op: 'set_unique', name: c.name, unique: c.unique });
      }
      for (const c of cols.filter((c) => !c.orig && !c.removed && c.name.trim()))
        ops.push({ op: 'add_column', column: { name: c.name, type: c.type, nullable: !c.required, unique: c.unique, default: c.def } });
      for (const l of links.filter((l) => !l.orig && !l.removed && l.column && l.table && l.refColumn))
        ops.push({ op: 'add_fk', column: nameOf(l.column), references: { table: l.table, column: l.refColumn, onDelete: l.onDelete } });
      if ((description ?? '') !== (o.description ?? '')) ops.push({ op: 'comment', text: description });
      if (name !== o.name) ops.push({ op: 'rename_table', to: name });

      const retyped = cols.filter((c) => c.orig && !c.removed && c.type !== typeKey(c.orig.type));
      if (retyped.length) {
        const list = retyped.map((c) => `"${c.name}": ${typeKey(c.orig!.type)} → ${c.type}`).join(', ');
        const ok = await confirm(
          `Change ${list}? Existing values are converted. If any value doesn't fit the new type, nothing is changed and you'll see which one.`,
          { confirmLabel: 'Change and save' },
        );
        if (!ok) {
          setBusy(false);
          return;
        }
      }
      if (dropped.length) {
        const ok = await confirm(`Delete ${dropped.length === 1 ? `column "${dropped[0]!.orig!.name}"` : `${dropped.length} columns`} and all the data in ${dropped.length === 1 ? 'it' : 'them'}?`, {
          confirmLabel: 'Delete and save',
        });
        if (!ok) {
          setBusy(false);
          return;
        }
      }
      let finalName = o.name;
      if (ops.length) {
        const r = await api.patch<{ name: string; notes?: string[] }>(`/api/tables/${enc(o.name)}`, { ops });
        finalName = r.name;
        for (const n of r.notes ?? []) toast(n);
      }
      if (realtime !== o.realtime) await api.post(`/api/tables/${enc(finalName)}/realtime`, { enabled: realtime });
      toast(ops.length || realtime !== o.realtime ? 'Table saved.' : 'Nothing changed.');
      props.onSaved(finalName, o.name);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  // ⌘/Ctrl + Enter saves
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        if (!busy && name) void save();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const linkTables = useMemo(() => ['auth.users', ...props.tables.map((t) => t.name).filter((t) => t !== props.editName)], [props.tables, props.editName]);

  return (
    <Modal
      className="designer"
      title={editing ? <>Edit table <code>{props.editName}</code></> : 'New table'}
      onClose={props.onClose}
      wide
      footer={
        <>
          <span className="muted small">{editing ? 'Changing a type converts the values already saved.' : 'You can change all of this later.'}</span>
          <span className="spacer" />
          <button className="btn" onClick={props.onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={busy || !name || (editing && !orig)}>
            {busy ? 'Saving…' : editing ? 'Save' : 'Create table'} <kbd className="kbd-in">{isMac ? '⌘' : 'Ctrl'}↵</kbd>
          </button>
        </>
      }
    >
      <ErrorBox error={error} />
      {editing && !orig ? (
        <Skeleton lines={6} />
      ) : (
        <>
          <section className="d-sec">
            <div className="d-row">
              <label className="d-label" htmlFor="d-name">Name</label>
              <input id="d-name" value={name} autoFocus={!editing} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_'))} placeholder="orders" spellCheck={false} />
            </div>
            <div className="d-row">
              <label className="d-label" htmlFor="d-desc">Description</label>
              <input id="d-desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Optional — a note for you and your team" dir="auto" />
            </div>
          </section>

          <section className="d-sec">
            <div className="d-opt">
              <IconLock size={18} className="d-opt-ico" />
              <div>
                <b>Access rules are always on</b>
                <div className="muted small">
                  Apps only see rows a rule allows.{' '}
                  {editing ? `This table has ${orig?.policies.length ?? 0} rule(s): change them in the "Access rules" view.` : 'Choose who can use this table:'}
                </div>
                {!editing && (
                  <div className="access-pills">
                    {ACCESS.map((a) => (
                      <button key={a.id} className={`chip ${access === a.id ? 'on' : ''}`} onClick={() => setAccess(a.id)} title={a.text}>
                        {a.title.replace(' ⚠', '')}
                      </button>
                    ))}
                  </div>
                )}
                {!editing && <div className={`small ${access === 'authenticated_write' ? 'text-bad' : 'muted'}`}>{ACCESS.find((a) => a.id === access)?.text}</div>}
              </div>
            </div>
            <label className="d-opt check">
              <input type="checkbox" checked={realtime} onChange={(e) => setRealtime(e.target.checked)} />
              <div>
                <b>Realtime</b>
                <div className="muted small">Send new, changed and deleted rows to apps live — only to users the rules let read them.</div>
              </div>
            </label>
          </section>

          <section className="d-sec">
            <div className="d-sec-head">
              <h4>Columns</h4>
            </div>
            <div className="d-cols" role="table" aria-label="Columns">
              <div className="d-col head" role="row">
                <span />
                <span>Name</span>
                <span>Type</span>
                <span>Default</span>
                <span title="Must have a value">Required</span>
                <span title="No two rows may have the same value">Unique</span>
                <span />
              </div>
              {live.map((c) => {
                const canDrag = !c.orig;
                return (
                  <div
                    key={c.key}
                    className={`d-col ${c.orig ? 'existing' : ''}`}
                    role="row"
                    draggable={canDrag}
                    onDragStart={() => (dragKey.current = c.key)}
                    onDragOver={(e) => {
                      if (!dragKey.current || !canDrag) return;
                      e.preventDefault();
                      const from = cols.findIndex((x) => x.key === dragKey.current);
                      const to = cols.findIndex((x) => x.key === c.key);
                      if (from < 0 || to < 0 || from === to) return;
                      const next = [...cols];
                      const [m] = next.splice(from, 1);
                      next.splice(to, 0, m!);
                      setCols(next);
                    }}
                    onDragEnd={() => (dragKey.current = null)}
                  >
                    <span className={`d-drag ${canDrag ? '' : 'off'}`} title={canDrag ? 'Drag to reorder' : 'Existing columns keep their place'}>
                      <IconDrag size={15} />
                    </span>
                    <span className="d-name">
                      {(c.locked === 'id' || c.orig?.is_pk) && <IconKey size={13} className="pk-icon" />}
                      <input
                        value={c.name}
                        disabled={!!c.locked}
                        placeholder="column_name"
                        aria-label="Column name"
                        spellCheck={false}
                        onChange={(e) => set(c.key, { name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })}
                      />
                    </span>
                    {c.locked === 'id' ? (
                      <TypeSelect value={idType} only={['int8', 'uuid']} onChange={(v) => setIdType(v as 'int8' | 'uuid')} />
                    ) : (
                      <TypeSelect
                        value={c.type}
                        disabled={c.locked === 'created_at' || c.locked === 'user_id'}
                        only={c.orig?.is_identity ? ['int2', 'int4', 'int8'] : undefined}
                        onChange={(v) => set(c.key, { type: v, def: fitsDefault(c.def, v) ? c.def : { kind: 'none', value: '' } })}
                      />
                    )}
                    {c.locked === 'id' ? (
                      <span className="d-fixed muted small">{idType === 'uuid' ? 'random UUID' : 'numbers itself'}</span>
                    ) : c.def.kind === 'custom' ? (
                      <span className="d-fixed mono muted small" title={c.def.value}>
                        {c.def.value}
                      </span>
                    ) : (
                      <span className="d-def">
                        <select
                          value={c.def.kind}
                          disabled={!!c.locked}
                          aria-label="Default"
                          onChange={(e) => set(c.key, { def: { kind: e.target.value as DefaultKind, value: '' } })}
                        >
                          <option value="none">None</option>
                          <option value="value">Value…</option>
                          {/^(timestamptz|timestamp|date|time|timetz)$/.test(c.type) && <option value="now">Now</option>}
                          {c.type === 'uuid' && <option value="uuid">Random UUID</option>}
                          {c.type === 'uuid' && <option value="auth_uid">Signed-in user</option>}
                        </select>
                        {c.def.kind === 'value' && (
                          <input value={c.def.value} placeholder="value" aria-label="Default value" dir="auto" onChange={(e) => set(c.key, { def: { kind: 'value', value: e.target.value } })} />
                        )}
                      </span>
                    )}
                    <span className="d-check">
                      <input type="checkbox" checked={c.required} disabled={!!c.locked || c.orig?.is_pk} onChange={(e) => set(c.key, { required: e.target.checked })} aria-label="Required" />
                    </span>
                    <span className="d-check">
                      <input
                        type="checkbox"
                        checked={c.unique || c.locked === 'id' || !!c.orig?.is_pk}
                        disabled={!!c.locked || c.orig?.is_pk}
                        onChange={(e) => set(c.key, { unique: e.target.checked })}
                        aria-label="Unique"
                      />
                    </span>
                    <span>
                      {c.locked !== 'id' && !c.orig?.is_pk && !(c.locked === 'user_id' && access === 'owner_all') && (
                        <button
                          className="icon-btn"
                          aria-label={`Remove ${c.name || 'column'}`}
                          title="Remove"
                          onClick={() => (c.orig ? set(c.key, { removed: true }) : setCols(cols.filter((x) => x.key !== c.key)))}
                        >
                          <IconClose size={14} />
                        </button>
                      )}
                    </span>
                  </div>
                );
              })}
              <button
                className="d-add"
                onClick={() => setCols([...cols, { key: nextKey(), orig: null, name: '', type: 'text', def: { kind: 'none', value: '' }, required: false, unique: false, removed: false }])}
              >
                <IconPlus size={14} /> Add column
              </button>
              {cols.some((c) => c.orig && c.removed) && (
                <p className="small text-bad">
                  Will be deleted with their data: {cols.filter((c) => c.orig && c.removed).map((c) => c.orig!.name).join(', ')}{' '}
                  <button className="link-btn" onClick={() => setCols(cols.map((c) => ({ ...c, removed: false })))}>
                    Undo
                  </button>
                </p>
              )}
            </div>
          </section>

          <section className="d-sec">
            <div className="d-sec-head">
              <h4>Links to other tables</h4>
              <span className="muted small">A column that points at a row in another table (a foreign key), e.g. an order's customer.</span>
            </div>
            {links
              .filter((l) => !l.removed)
              .map((l) => {
                const tcols = targets[l.table] ?? [];
                return (
                  <div className="d-link" key={l.key}>
                    <IconLink size={15} className="muted" />
                    {l.orig ? (
                      <span className="d-fixed mono">{cols.find((c) => c.key === l.column)?.name ?? l.orig.column}</span>
                    ) : (
                      <select value={l.column} aria-label="Column" onChange={(e) => setLinks(links.map((x) => (x.key === l.key ? { ...x, column: e.target.value } : x)))}>
                        <option value="">column…</option>
                        {live
                          .filter((c) => c.name && !c.locked)
                          .map((c) => (
                            <option key={c.key} value={c.key}>
                              {c.name}
                            </option>
                          ))}
                      </select>
                    )}
                    <span className="muted">→</span>
                    {l.orig ? (
                      <span className="d-fixed mono">
                        {l.table}.{l.refColumn}
                      </span>
                    ) : (
                      <>
                        <select
                          value={l.table}
                          aria-label="Table"
                          onChange={(e) => setLinks(links.map((x) => (x.key === l.key ? { ...x, table: e.target.value, refColumn: e.target.value === 'auth.users' ? 'id' : '' } : x)))}
                        >
                          <option value="">table…</option>
                          {linkTables.map((t) => (
                            <option key={t} value={t}>
                              {t === 'auth.users' ? 'Users (sign-in accounts)' : t}
                            </option>
                          ))}
                        </select>
                        <select value={l.refColumn} aria-label="Column in that table" onChange={(e) => setLinks(links.map((x) => (x.key === l.key ? { ...x, refColumn: e.target.value } : x)))}>
                          <option value="">column…</option>
                          {tcols
                            .filter((c) => c.is_pk || c.unique)
                            .map((c) => (
                              <option key={c.name} value={c.name}>
                                {c.name}
                              </option>
                            ))}
                        </select>
                      </>
                    )}
                    <select
                      value={l.onDelete}
                      disabled={!!l.orig}
                      aria-label="When that row is deleted"
                      title="When the row it points at is deleted"
                      onChange={(e) => setLinks(links.map((x) => (x.key === l.key ? { ...x, onDelete: e.target.value } : x)))}
                    >
                      <option value="no action">If deleted: block</option>
                      <option value="cascade">If deleted: delete this row too</option>
                      <option value="set null">If deleted: clear the link</option>
                      <option value="restrict">If deleted: block (strict)</option>
                      {l.orig && l.onDelete === 'set default' && <option value="set default">If deleted: set default</option>}
                    </select>
                    <button
                      className="icon-btn"
                      aria-label="Remove link"
                      onClick={() => setLinks(l.orig ? links.map((x) => (x.key === l.key ? { ...x, removed: true } : x)) : links.filter((x) => x.key !== l.key))}
                    >
                      <IconClose size={14} />
                    </button>
                  </div>
                );
              })}
            <button
              className="d-add"
              onClick={() => setLinks([...links, { key: nextKey(), orig: null, column: '', table: '', refColumn: '', onDelete: 'no action', removed: false }])}
            >
              <IconPlus size={14} /> Add link
            </button>
          </section>
        </>
      )}
    </Modal>
  );
}

// ======================================================================== row form
interface FieldState {
  value: string;
  isNull: boolean;
  touched: boolean;
}

/** Turn what was typed in a grid cell into the value sent to the database. */
function inlineValue(c: Column, text: string): unknown {
  const textual = /char|text|uuid|citext|name/.test(c.type);
  if (text === '' && c.nullable && !textual) return null;
  if (c.type === 'boolean') return text === 'true';
  if (c.type === 'json' || c.type === 'jsonb') {
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`"${c.name}" must be valid JSON`);
    }
  }
  return text;
}

/** The link of a column whose rows can be listed (the app's users, or a table of yours). */
const pickable = (links: ForeignKey[], column: string) =>
  links.find((f) => f.column === column && (f.table === 'auth.users' || !f.table.includes('.')));

/** Choose the row a linked column points at: users by email, other tables by name. */
function LinkPicker(props: {
  table: string;
  link: ForeignKey;
  current: unknown;
  nullable: boolean;
  onPick: (value: string | null) => void | Promise<void>;
  onClose: () => void;
}) {
  const { link, onClose } = props;
  const users = link.table === 'auth.users';
  const [q, setQ] = useState('');
  const [found, setFound] = useState<{ rows: { value: string; label: string | null }[]; more: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let old = false;
    const t = setTimeout(
      () =>
        api
          .get<{ rows: { value: string; label: string | null }[]; more: boolean }>(`/api/tables/${enc(props.table)}/links/${enc(link.column)}?q=${encodeURIComponent(q)}`)
          .then((d) => !old && (setFound(d), setError(null)))
          .catch((e: Error) => !old && setError(e.message)),
      q ? 250 : 0,
    );
    return () => {
      old = true;
      clearTimeout(t);
    };
  }, [q, props.table, link.column]);
  // Escape closes only this window, not the row form under it
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener('keydown', key, true);
    return () => window.removeEventListener('keydown', key, true);
  }, [onClose]);
  const pick = async (value: string | null) => {
    setBusy(true);
    try {
      await props.onPick(value);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const current = props.current === null || props.current === undefined ? null : String(props.current);
  return createPortal(
    <Modal title={users ? 'Choose a user' : `Choose a row of ${link.table}`} onClose={onClose}>
      <ErrorBox error={error} />
      <input
        autoFocus
        value={q}
        dir="auto"
        onChange={(e) => setQ(e.target.value)}
        placeholder={users ? 'Search by email or ID' : 'Search by name or ID'}
        aria-label="Search"
      />
      <div className="link-list">
        {found?.rows.map((r) => (
          <button key={r.value} type="button" className="pop-item" disabled={busy} aria-pressed={r.value === current} onClick={() => void pick(r.value)}>
            <span className="link-row">
              <span dir="auto">{r.label || (users ? '(no email)' : r.value)}</span>
              {(users || r.label) && <span className="muted small mono">{r.value}</span>}
            </span>
            {r.value === current && <IconCheck size={14} />}
          </button>
        ))}
        {!found && !error && <Skeleton lines={4} />}
        {found && !found.rows.length && <p className="muted small">{q ? 'Nothing matches your search.' : users ? 'No users yet.' : 'No rows yet.'}</p>}
        {found?.more && <p className="muted small">Showing the first 50. Search to find others.</p>}
      </div>
      <div className="modal-actions">
        {props.nullable && current !== null && (
          <button className="btn ghost" disabled={busy} onClick={() => void pick(null)}>
            Clear (NULL)
          </button>
        )}
        <span className="spacer" />
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
      </div>
    </Modal>,
    document.body,
  );
}

function RowForm(props: {
  table: string;
  columns: Column[];
  links: ForeignKey[];
  row: Row | null;
  copyOf?: Row | null; // a new row that starts with this one's values
  primaryKey: string[];
  onDuplicate: (row: Row) => void;
  onClose: () => void;
  onSaved: () => void;
}) {
  const isNew = props.row === null;
  const columns = props.columns.filter((c) => !isNew || !c.is_generated);
  // Values the database fills in by itself stay out of a copy: it gets its own
  const automatic = (c: Column) => c.is_identity || ((c.is_pk || c.unique) && !!c.default);
  const [fields, setFields] = useState<Record<string, FieldState>>(() =>
    Object.fromEntries(
      props.columns.map((c) => {
        const copied = !!props.copyOf && !c.is_generated && !automatic(c);
        const v = copied ? props.copyOf![c.name] : props.row?.[c.name];
        return [
          c.name,
          {
            value: v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v),
            isNull: (!isNew || copied) && v === null,
            touched: copied,
          },
        ];
      }),
    ),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [choosing, setChoosing] = useState<ForeignKey | null>(null);

  const set = (name: string, patch: Partial<FieldState>) =>
    setFields((f) => ({ ...f, [name]: { ...f[name]!, ...patch, touched: true } }));

  function collect(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const c of props.columns) {
      const f = fields[c.name]!;
      if (isNew && !f.touched) continue; // let the database fill defaults
      if (!isNew && !f.touched) continue; // unchanged
      if (f.isNull) {
        out[c.name] = null;
        continue;
      }
      if (c.type === 'jsonb' || c.type === 'json') {
        try {
          out[c.name] = JSON.parse(f.value);
        } catch {
          throw new Error(`"${c.name}" must be valid JSON`);
        }
      } else if (c.type === 'boolean') {
        out[c.name] = f.value === 'true';
      } else {
        if (isNew && f.value === '' && !(props.copyOf?.[c.name] === '')) continue; // (a copied empty text stays empty)
        out[c.name] = f.value;
      }
    }
    return out;
  }

  const pkValue = () => Object.fromEntries(props.primaryKey.map((k) => [k, props.row![k]]));

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const values = collect();
      if (isNew) await api.post(`/api/tables/${enc(props.table)}/rows`, { values });
      else if (Object.keys(values).length) await api.patch(`/api/tables/${enc(props.table)}/rows`, { pk: pkValue(), values });
      props.onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!(await confirm('Delete this row?', { detail: `This cannot be undone.${productionNote()}`, confirmLabel: 'Delete row' }))) return;
    setBusy(true);
    try {
      await api.del(`/api/tables/${enc(props.table)}/rows`, { pk: pkValue() });
      props.onSaved();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal title={props.copyOf ? `Duplicate row in ${props.table}` : isNew ? `Insert row into ${props.table}` : `Row in ${props.table}`} onClose={props.onClose} wide>
      <ErrorBox error={error} />
      <div className="form-grid">
        {columns.map((c) => {
          const f = fields[c.name]!;
          const auto = isNew && (c.is_identity || c.default);
          return (
            <Field
              key={c.name}
              label={`${c.name}  ·  ${c.type}${c.nullable ? '' : '  ·  required'}`}
              hint={auto ? `Leave empty to use default${c.default ? `: ${c.default}` : ''}` : undefined}
            >
              <div className="input-row">
                {c.type === 'boolean' || c.enum_values ? (
                  <select value={f.value} disabled={f.isNull || c.is_generated} onChange={(e) => set(c.name, { value: e.target.value })}>
                    <option value="">—</option>
                    {(c.enum_values ?? ['true', 'false']).map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                ) : c.type === 'jsonb' || c.type === 'json' ? (
                  <textarea
                    rows={4}
                    value={f.value}
                    disabled={f.isNull}
                    onChange={(e) => set(c.name, { value: e.target.value })}
                    spellCheck={false}
                  />
                ) : (
                  <input
                    value={f.value}
                    disabled={f.isNull || c.is_generated}
                    placeholder={auto ? 'default' : ''}
                    onChange={(e) => set(c.name, { value: e.target.value })}
                  />
                )}
                {pickable(props.links, c.name) && (
                  <button type="button" className="btn small" onClick={() => setChoosing(pickable(props.links, c.name)!)}>
                    Choose…
                  </button>
                )}
                {c.nullable && !c.is_generated && (
                  <label className="null-toggle">
                    <input type="checkbox" checked={f.isNull} onChange={(e) => set(c.name, { isNull: e.target.checked })} />
                    NULL
                  </label>
                )}
              </div>
            </Field>
          );
        })}
      </div>
      <div className="modal-actions">
        {!isNew && (
          <>
            <button className="btn danger ghost" onClick={remove} disabled={busy}>
              Delete
            </button>
            <button className="btn ghost" onClick={() => props.onDuplicate(props.row!)} disabled={busy}>
              Duplicate
            </button>
          </>
        )}
        <span className="spacer" />
        <button className="btn" onClick={props.onClose}>
          Cancel
        </button>
        <button className="btn primary" onClick={save} disabled={busy}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
      {choosing && (
        <LinkPicker
          table={props.table}
          link={choosing}
          current={fields[choosing.column]!.isNull ? null : fields[choosing.column]!.value || null}
          nullable={!!props.columns.find((c) => c.name === choosing.column)?.nullable}
          onPick={(v) => {
            set(choosing.column, { value: v ?? '', isNull: v === null });
            setChoosing(null);
          }}
          onClose={() => setChoosing(null)}
        />
      )}
    </Modal>
  );
}

// ======================================================================== security
function Security({ detail, onChanged }: { detail: TableDetail; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [template, setTemplate] = useState('owner_all');
  const uuidCols = detail.columns.filter((c) => c.type === 'uuid').map((c) => c.name);
  const [ownerCol, setOwnerCol] = useState(uuidCols.includes('user_id') ? 'user_id' : (uuidCols[0] ?? ''));
  const t = enc(detail.name);

  async function run(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <div className="security">
      <ErrorBox error={error} />
      <div className={`notice ${detail.rls ? 'ok' : 'bad'}`}>
        <div>
          <b>Row-level security is {detail.rls ? 'ON' : 'OFF'}</b>
          <div className="small">
            {detail.rls
              ? 'Only the access rules below decide who can see or change rows.'
              : 'Warning: every signed-in user can read and change ALL rows. Turn it on.'}
          </div>
        </div>
        <button
          className={`btn small ${detail.rls ? 'ghost danger' : 'primary'}`}
          onClick={async () => {
            if (detail.rls && !(await confirm('Turning security off exposes all rows. Are you sure?'))) return;
            run(() => api.post(`/api/tables/${t}/rls`, { enabled: !detail.rls }));
          }}
        >
          {detail.rls ? 'Turn off' : 'Turn on'}
        </button>
      </div>

      <h4 className="form-section">Access rules</h4>
      {detail.policies.length === 0 && (
        <p className="muted small">No rules yet → the table is private (only your server with the service key can access it).</p>
      )}
      {detail.policies.map((p) => (
        <div className="policy" key={p.name}>
          <div>
            <b>{p.name}</b>
            <div className="muted small mono">
              {p.command} · {Array.isArray(p.roles) ? p.roles.join(', ') : p.roles}
              {p.using ? ` · using ${p.using}` : ''}
            </div>
          </div>
          <button
            className="btn ghost small danger"
            onClick={async () =>
              (await confirm(`Remove rule "${p.name}"?`)) && run(() => api.del(`/api/tables/${t}/policies/${enc(p.name)}`))
            }
          >
            Remove
          </button>
        </div>
      ))}

      <h4 className="form-section">Add a rule</h4>
      <div className="add-rule">
        <select value={template} onChange={(e) => setTemplate(e.target.value)}>
          {[...ACCESS.filter((a) => a.id !== 'private'), REQUIRE_MFA].map((a) => (
            <option key={a.id} value={a.id}>
              {a.title}
            </option>
          ))}
        </select>
        {template === 'owner_all' && (
          <select value={ownerCol} onChange={(e) => setOwnerCol(e.target.value)}>
            {uuidCols.length === 0 && <option value="">(add a uuid user_id column first)</option>}
            {uuidCols.map((c) => (
              <option key={c} value={c}>
                owner column: {c}
              </option>
            ))}
          </select>
        )}
        <button
          className="btn primary small"
          onClick={() => run(() => api.post(`/api/tables/${t}/policies`, { template, ownerColumn: ownerCol || undefined }))}
        >
          Add rule
        </button>
      </div>
      <p className="muted small">{[...ACCESS, REQUIRE_MFA].find((a) => a.id === template)?.text}</p>
    </div>
  );
}

function DeleteTable({ name, onClose, onDeleted }: { name: string; onClose: () => void; onDeleted: () => void }) {
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title="Delete table" onClose={onClose}>
      <p>
        This permanently deletes <b>{name}</b> and all its rows.
        {inProduction() && <b className="text-bad"> You are in production: apps using this table stop working.</b>}
      </p>
      <ErrorBox error={error} />
      <Field label={`Type "${name}" to confirm`}>
        <input value={confirm} onChange={(e) => setConfirm(e.target.value)} autoFocus />
      </Field>
      <div className="modal-actions">
        <span className="spacer" />
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button
          className="btn danger"
          disabled={confirm !== name}
          onClick={async () => {
            try {
              await api.del(`/api/tables/${enc(name)}`, { confirm });
              onClose();
              onDeleted();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        >
          Delete permanently
        </button>
      </div>
    </Modal>
  );
}
