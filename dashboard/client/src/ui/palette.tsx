// ⌘K / Ctrl+K: jump to any page, table, function, job or webhook, or open the SQL editor.
import { useEffect, useMemo, useRef, useState } from 'react';
import { IconEnter, IconSearch } from './icons';
import { api } from '../api';

interface Item {
  group: string;
  label: string;
  hint?: string;
  go: () => void;
}

const PAGES: [string, string][] = [
  ['overview', 'Overview'],
  ['tables', 'Table Editor'],
  ['users', 'Authentication'],
  ['storage', 'Storage'],
  ['functions', 'Functions'],
  ['automations', 'Jobs & Webhooks'],
  ['rules', 'Access rules'],
  ['account', 'Your account (password, 2-step)'],
  ['settings/ai', 'AI assistants (MCP keys)'],
  ['settings/alerts', 'Alerts (email / WhatsApp)'],
  ['settings/keys', 'Secret key (service_role)'],
  ['settings/activity', 'Activity log'],
  ['tables/+new', 'New table'],
  ['realtime', 'Realtime'],
  ['messaging', 'Messaging'],
  ['settings', 'API & Settings'],
  ['project', 'Project settings (rename, environments, export, new keys, archive)'],
  ['settings/projects', 'All projects (new, import, restore)'],
  ['database', 'Database (functions, triggers, enums, schemas)'],
  ['database/browse', 'Browse any table (read only)'],
  ['changes', 'Changes (dev → staging → production)'],
  ['settings/connect', 'Connect your app (URL and public key)'],
];

const nav = (hash: string) => {
  window.location.hash = hash;
};

/** Score a fuzzy match (letters in order); 0 = no match. Earlier, tighter matches score higher. */
function score(query: string, text: string): number {
  if (!query) return 1;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const direct = t.indexOf(q);
  if (direct >= 0) return 1000 - direct;
  let ti = 0;
  let gaps = 0;
  for (const ch of q) {
    const at = t.indexOf(ch, ti);
    if (at < 0) return 0;
    gaps += at - ti;
    ti = at + 1;
  }
  return 500 - gaps;
}

export function openPalette() {
  window.dispatchEvent(new Event('hse:palette'));
}

export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [items, setItems] = useState<Item[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    const onOpen = () => setOpen(true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('hse:palette', onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('hse:palette', onOpen);
    };
  }, []);

  // Fresh list every time it opens.
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActive(0);
    setTimeout(() => inputRef.current?.focus(), 10);
    const base: Item[] = [
      ...PAGES.map(([id, label]) => ({ group: 'Go to', label, go: () => nav(`#${id}`) })),
      { group: 'Do', label: 'Open the SQL editor', hint: 'bottom-right button', go: () => window.dispatchEvent(new Event('hse:sql-open')) },
    ];
    setItems(base);
    const safe = <T,>(p: Promise<T>) => p.catch(() => null);
    Promise.all([
      safe(api.get<{ tables: { name: string }[] }>('/api/tables')),
      safe(api.get<{ functions: { name: string }[] }>('/api/functions')),
      safe(api.get<{ jobs: { id: string; name: string }[] }>('/api/jobs')),
      safe(api.get<{ webhooks: { id: string; name: string; table_name: string }[] }>('/api/webhooks')),
    ]).then(([t, f, j, w]) =>
      setItems([
        ...base,
        ...(t?.tables ?? []).map((x) => ({ group: 'Tables', label: x.name, go: () => nav(`#tables/${encodeURIComponent(x.name)}`) })),
        ...(f?.functions ?? []).map((x) => ({ group: 'Functions', label: x.name, go: () => nav(`#functions/${encodeURIComponent(x.name)}`) })),
        ...(j?.jobs ?? []).map((x) => ({ group: 'Scheduled jobs', label: x.name, go: () => nav(`#automations/job/${x.id}`) })),
        ...(w?.webhooks ?? []).map((x) => ({ group: 'Webhooks', label: x.name, hint: x.table_name, go: () => nav(`#automations/hook/${x.id}`) })),
      ]),
    );
  }, [open]);

  const results = useMemo(
    () =>
      items
        .map((it) => ({ it, s: Math.max(score(query, it.label), score(query, `${it.group} ${it.label}`) * 0.6) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, 40)
        .map((x) => x.it),
    [items, query],
  );

  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    listRef.current?.querySelector('.palette-item.active')?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  if (!open) return null;
  const choose = (it: Item | undefined) => {
    if (!it) return;
    setOpen(false);
    it.go();
  };
  let lastGroup = '';
  return (
    <div className="modal-bg palette-bg" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div className="palette" role="dialog" aria-label="Search">
        <div className="palette-input">
          <IconSearch size={17} />
          <input
            ref={inputRef}
            value={query}
            placeholder="Search pages, tables, functions, jobs…"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActive((a) => Math.min(results.length - 1, a + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActive((a) => Math.max(0, a - 1));
              } else if (e.key === 'Enter') {
                choose(results[active]);
              } else if (e.key === 'Escape') {
                setOpen(false);
              }
            }}
          />
          <kbd>esc</kbd>
        </div>
        <div className="palette-list" ref={listRef}>
          {results.length === 0 && <p className="muted pad">Nothing matches “{query}”.</p>}
          {results.map((it, i) => {
            const head = it.group !== lastGroup ? <div className="palette-group">{it.group}</div> : null;
            lastGroup = it.group;
            return (
              <div key={`${it.group}:${it.label}:${i}`}>
                {head}
                <button className={`palette-item ${i === active ? 'active' : ''}`} onMouseMove={() => setActive(i)} onClick={() => choose(it)}>
                  <span>{it.label}</span>
                  {it.hint && <span className="muted small">{it.hint}</span>}
                  {i === active && <IconEnter size={14} className="palette-enter" />}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Pages call this to follow "#page/<name>" links (from the palette or shared URLs). */
export function hashParts(): string[] {
  return window.location.hash.replace(/^#/, '').split('/').map(decodeURIComponent);
}
