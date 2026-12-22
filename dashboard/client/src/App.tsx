import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api } from './api';
import { Login } from './pages/Login';
import { Join } from './pages/Join';
import { Overview } from './pages/Overview';
import { Tables } from './pages/Tables';
import { Users } from './pages/Users';
import { SECTIONS, Settings } from './pages/Settings';
import { Storage } from './pages/Storage';
import { Functions } from './pages/Functions';
import { Automations } from './pages/Automations';
import { Realtime } from './pages/Realtime';
import { Messaging } from './pages/Messaging';
import { AccessRules } from './pages/AccessRules';
import { Changes } from './pages/Changes';
import { Database } from './pages/Database';
import { Account } from './pages/Account';
import { About } from './pages/About';
import { TopBar } from './ui/topbar';
import { BackContext } from './ui/back';
import { ProjectSettings } from './pages/ProjectSettings';
import { pageTitle } from './ui/kit';
import { FloatingSql, RailTip, SqlRailButton, showDetail, useDrag, usePhone, useStored } from './ui/layout';
import { PhoneHeader, PhoneTabs, tabLabel, usePhoneTouch } from './ui/phone';
import { FeedbackHost } from './ui/feedback';
import { CommandPalette, openPalette } from './ui/palette';
import { StatusBar } from './ui/statusbar';
import { inApp } from './app-shell';
import { clearEdits, noteEdit, okToLeave } from './ui/unsaved';
import { KIND_LABEL, ProjectSwitcher, ensureProjects, reloadProjects, selectedEnv, useEnvRef, useProjects } from './ui/projects';
import {
  IconAccount,
  IconInfo,
  IconRefresh,
  IconFunctions,
  IconJobs,
  IconMessaging,
  IconOverview,
  IconDatabase,
  IconPromote,
  IconProjectSettings,
  IconRealtime,
  IconRules,
  IconSearch,
  IconSettings,
  IconSignOut,
  IconStorage,
  IconTables,
  IconUsers,
} from './ui/icons';

type Page = 'project' | 'overview' | 'changes' | 'database' | 'tables' | 'rules' | 'users' | 'storage' | 'functions' | 'automations' | 'realtime' | 'messaging' | 'settings' | 'account' | 'about';
type Icon = typeof IconTables;
interface NavItem {
  id: Page;
  label: string;
  icon: Icon;
  tip?: string; // longer name for the tooltip when the menu is narrow
}
// The left menu: a heading per group (shown when the menu is wide; a thin line when narrow).
const GROUPS: { heading?: string; items: NavItem[] }[] = [
  { items: [{ id: 'overview', label: 'Overview', icon: IconOverview }] },
  {
    heading: 'Data',
    items: [
      { id: 'tables', label: 'Table Editor', icon: IconTables },
      { id: 'database', label: 'Database', icon: IconDatabase, tip: 'Database: functions, triggers, enums, schemas' },
      { id: 'rules', label: 'Access rules', icon: IconRules },
      { id: 'storage', label: 'Storage', icon: IconStorage },
    ],
  },
  {
    heading: 'Users & messaging',
    items: [
      { id: 'users', label: 'Authentication', icon: IconUsers },
      { id: 'messaging', label: 'Messaging', icon: IconMessaging },
    ],
  },
  {
    heading: 'Code',
    items: [
      { id: 'functions', label: 'Functions', icon: IconFunctions },
      { id: 'automations', label: 'Jobs & Webhooks', icon: IconJobs },
      { id: 'realtime', label: 'Realtime', icon: IconRealtime },
    ],
  },
  {
    heading: 'Project',
    items: [
      { id: 'project', label: 'Project settings', icon: IconProjectSettings, tip: 'Project settings: name, environments, export, danger zone' },
      { id: 'changes', label: 'Changes', icon: IconPromote, tip: 'Changes: dev → staging → production' },
    ],
  },
];
// At the bottom of the menu, with the SQL editor
const SETTINGS: NavItem = { id: 'settings', label: 'API & Settings', icon: IconSettings, tip: 'API & Settings: keys, projects, servers, alerts' };
const PAGES = [...GROUPS.flatMap((g) => g.items), SETTINGS];
// Menu widths: icons only, or with names (drag the gap beside it: 180–360; drag it thin for icons only)
const NARROW = 56;
const WIDE_MIN = 180;
const WIDE_MAX = 360;

interface Session {
  admin: { id: string; email: string } | null;
  needsSetup: boolean;
  projectName?: string;
  product?: { name: string; version: string };
}

// Pages reached from the menu's bottom buttons, not the list
const EXTRA: Partial<Record<Page, string>> = { account: 'Your account', about: 'About' };
const labelOf = (page: Page) => PAGES.find((p) => p.id === page)?.label ?? EXTRA[page] ?? '';

function pageFromHash(hash = window.location.hash): Page {
  const h = hash.replace('#', '').split('/')[0] as Page;
  return PAGES.some((p) => p.id === h) || h in EXTRA ? h : 'overview';
}

export function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [hash, setHash] = useState(window.location.hash); // re-renders on page change
  const page = pageFromHash(); // read each render: a project switch changes the hash and the environment together
  const [wide, setWide] = useStored('menu:wide', true);
  const [menuW, setMenuW] = useStored('menu:width', 224);
  const [liveW, setLiveW] = useState<number | null>(null); // while dragging
  const dragStart = useRef(0);
  const dragLast = useRef(0);
  const onGapDown = useDrag(
    (dx) => setLiveW((dragLast.current = Math.min(WIDE_MAX, Math.max(NARROW, dragStart.current + dx)))),
    () => {
      const w = dragLast.current;
      setLiveW(null);
      if (w < (NARROW + WIDE_MIN) / 2) setWide(false);
      else {
        setWide(true);
        setMenuW(Math.max(WIDE_MIN, w));
      }
    },
  );
  const railW = liveW ?? (wide ? menuW : NARROW);
  const showWide = liveW !== null ? liveW >= WIDE_MIN : wide; // names appear while dragging past the minimum
  const phone = usePhone();
  const [menuOpen, setMenuOpen] = useState(false);
  const [inDetail, setInDetail] = useState(false); // phones: something picked from a page's list is open
  useEffect(() => {
    const on = (e: Event) => setInDetail((e as CustomEvent<boolean>).detail);
    window.addEventListener('hse:detail-state', on);
    return () => window.removeEventListener('hse:detail-state', on);
  }, []);
  const [projects] = useProjects();
  const env = useEnvRef(); // switching environment re-opens the page (fresh data) inside the same frame
  const [round, setRound] = useState(0); // Refresh (top bar) opens the page again the same way
  // Where you came from, for the Back link above the page title (the app has no browser buttons)
  const [trail, setTrail] = useState<string[]>([]);
  const last = trail[trail.length - 1];
  const backTo = (() => {
    if (!last) return null;
    const p = pageFromHash(last);
    const sub = decodeURIComponent(last.split('/')[1] ?? '');
    const name =
      (p === 'settings' && SECTIONS.find((s) => s.id === sub)?.label) ||
      (p === 'project' && sub && projects?.find((x) => x.ref === sub)?.name) ||
      labelOf(p);
    return { hash: last, name };
  })();
  const refreshPage = async () => {
    if (!(await okToLeave('Refresh'))) return;
    reloadProjects();
    setRound((n) => n + 1);
  };
  // phones: Back goes to the list first, then to the page you came from
  const mainCol = useRef<HTMLDivElement>(null);
  const goBack = inDetail ? () => showDetail(false) : backTo && !tabLabel(page) ? () => (window.location.hash = backTo.hash) : undefined;
  const pullSpinner = usePhoneTouch(mainCol, phone && !!session?.admin, { refresh: refreshPage, back: goBack });
  useLayoutEffect(() => {
    if (phone) mainCol.current?.querySelector('.content')?.scrollTo(0, 0); // every page starts at its top
  }, [page, phone]);
  useEffect(() => {
    if (session?.admin) ensureProjects(); // signed in after the page opened
  }, [session?.admin]);
  const sel = projects ? selectedEnv(projects) : null;

  const refresh = useCallback(() => {
    api.get<Session>('/api/session').then(setSession).catch(() => setSession({ admin: null, needsSetup: false }));
  }, []);

  useEffect(() => {
    refresh();
    const onHash = (e: HashChangeEvent) => {
      const to = window.location.hash;
      const from = new URL(e.oldURL).hash || '#overview';
      setHash(to);
      setTrail((t) => {
        if (t[t.length - 1] === (to || '#overview')) return t.slice(0, -1); // went back
        // tabs inside one page, and links that aren't pages, are not steps
        if (pageFromHash(from) === pageFromHash(to) || /^#(sql|join)\b/.test(from) || to === '#sql') return t;
        return [...t, from].slice(-20);
      });
      setMenuOpen(false); // picking a page closes the phone menu
    };
    const onOut = () => {
      setTrail([]);
      setSession((s) => (s ? { ...s, admin: null } : s));
    };
    window.addEventListener('hashchange', onHash);
    window.addEventListener('hse:signed-out', onOut);
    window.addEventListener('hse:saved', clearEdits);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener('hse:signed-out', onOut);
      window.removeEventListener('hse:saved', clearEdits);
    };
  }, [refresh]);

  // Browser tab: page · project (environment) — so several tabs can be told apart.
  useEffect(() => {
    // Project settings of another project (#project/<ref>) name that project
    const other = page === 'project' ? projects?.find((p) => p.ref === hash.split('/')[1]) : undefined;
    const where = other
      ? other.name
      : sel
        ? `${sel.project.name}${sel.env.kind === 'production' ? '' : ` (${KIND_LABEL[sel.env.kind]})`}`
        : session?.projectName;
    const label = labelOf(page);
    document.title = `${label ? `${label} · ` : ''}${pageTitle(where)}`;
  }, [session?.projectName, projects, sel?.project.name, sel?.env.kind, page, hash]);

  // In the app: ⌘1…⌘9 open the menu pages in order (the browser keeps these keys for its tabs)
  useEffect(() => {
    if (!inApp()) return;
    const key = (e: KeyboardEvent) => {
      const n = Number(e.key);
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || !(n >= 1 && n <= 9) || !PAGES[n - 1]) return;
      e.preventDefault();
      window.location.hash = PAGES[n - 1].id;
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);

  // Escape closes the phone menu
  useEffect(() => {
    if (!menuOpen) return;
    const key = (e: KeyboardEvent) => e.key === 'Escape' && setMenuOpen(false);
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [menuOpen]);

  if (!session) return <div className="center muted">Loading…</div>;
  // a one-time link from another admin (join, or a new password)
  const join = /^#join\/([\w-]{20,100})$/.exec(location.hash)?.[1];
  if (join) return <Join token={join} projectName={session.projectName} onDone={refresh} />;
  if (!session.admin) return <Login needsSetup={session.needsSetup} projectName={session.projectName} onDone={refresh} />;

  const link = (p: NavItem) => (
    <a key={p.id} href={`#${p.id}`} className={`rail-btn ${page === p.id ? 'active' : ''}`} data-tip={p.tip ?? p.label} aria-label={p.tip ?? p.label} aria-current={page === p.id ? 'page' : undefined}>
      <p.icon size={18} />
      <span className="rail-label">{p.label}</span>
    </a>
  );
  const kind = sel?.env.kind ?? 'production';
  // the colour line only matters when the project has more than one environment
  const showBand = !!sel && (kind !== 'production' || sel.project.environments.length > 1);
  return (
    <div className={`app env-${kind}${showBand ? ' env-band' : ''}`} style={{ '--rail-w': `${phone ? 0 : railW}px` } as React.CSSProperties}>
      {phone && (
        <PhoneHeader
          main={mainCol}
          at={`${page}:${inDetail}:${env}:${round}`}
          fallbackName={session.projectName}
          onBack={goBack}
          backName={inDetail ? 'the list' : backTo?.name}
        />
      )}
      <div className="layout" data-tauri-drag-region>
        {phone && menuOpen && <div className="phone-menu-bg" onClick={() => setMenuOpen(false)} />}
        <aside className={`rail${showWide || phone ? ' wide' : ''}${phone ? ' phone' : ''}${menuOpen ? ' open' : ''}`} aria-label="Main menu"
          style={phone ? undefined : { width: railW }}
          data-tauri-drag-region
          inert={phone && !menuOpen}
          // Phone menu: any page link, Search, the SQL editor or Refresh closes it (even the page already open)
          onClickCapture={(e) => phone && (e.target as Element).closest('a, .rail-search, .rail-sql, .rail-refresh') && setMenuOpen(false)}
        >
          {!phone && <ProjectSwitcher fallbackName={session.projectName} />}
          <button className="rail-btn rail-search" data-tip="Search  ⌘K" aria-label="Search (Ctrl/⌘ + K)" onClick={openPalette}>
            <IconSearch size={17} />
            <span className="rail-label">Search</span>
            <kbd className="rail-label rail-kbd">⌘K</kbd>
          </button>
          <nav>
            {/* phones: only what has no tab of its own */}
            {GROUPS.map((g) => (phone ? { ...g, items: g.items.filter((p) => !tabLabel(p.id)) } : g)).filter((g) => g.items.length).map((g, i) => (
              <div className="rail-group" key={i}>
                {g.heading && <div className="rail-heading">{g.heading}</div>}
                {g.items.map(link)}
              </div>
            ))}
          </nav>
          <div className="rail-foot">
            <div className="rail-group">
              <SqlRailButton />
              {link(SETTINGS)}
              {phone && link({ id: 'about', label: 'About & updates', icon: IconInfo })}
              {phone && ( // for narrow windows with a mouse: nothing to pull down
                <button className="rail-btn rail-refresh" onClick={refreshPage}>
                  <IconRefresh size={18} />
                  <span className="rail-label">Refresh this page</span>
                </button>
              )}
            </div>
            <div className="rail-group">
              <a href="#account" className={`rail-btn ${page === 'account' ? 'active' : ''}`} data-tip={`${session.admin.email} · your account`} aria-label="Your account">
                <IconAccount size={18} />
                <span className="rail-label rail-ellipsis">{session.admin.email}</span>
              </a>
              <button
                className="rail-btn"
                data-tip="Sign out"
                aria-label="Sign out"
                onClick={async () => {
                  await api.post('/api/logout').catch(() => {});
                  refresh();
                }}
              >
                <IconSignOut size={17} />
                <span className="rail-label">Sign out</span>
              </button>
            </div>
          </div>
        </aside>
        {!phone && (
          <div
            className="rail-gap"
            role="separator"
            aria-orientation="vertical"
            title="Drag to resize the menu (thin = icons only) · double-click to switch"
            onPointerDown={(e) => {
              dragStart.current = dragLast.current = railW;
              onGapDown(e);
            }}
            onDoubleClick={() => setWide(!wide)}
          />
        )}
        <div className="main-col" ref={mainCol}>
        {phone && pullSpinner}
        {!phone && <TopBar page={page} onRefresh={refreshPage} />}
        <BackContext.Provider value={backTo}>
        <main className="content" data-page={page} key={`${env}:${round}`} onInput={noteEdit}>
          {phone && <h1 className="phone-title">{tabLabel(page) ?? labelOf(page)}</h1>}
          {page === 'overview' && <Overview projectName={session.projectName} />}
          {page === 'tables' && <Tables />}
          {page === 'users' && <Users />}
          {page === 'storage' && <Storage />}
          {page === 'functions' && <Functions />}
          {page === 'automations' && <Automations />}
          {page === 'realtime' && <Realtime />}
          {page === 'messaging' && <Messaging />}
          {page === 'rules' && <AccessRules />}
          {page === 'changes' && <Changes />}
          {page === 'database' && <Database />}
          {page === 'account' && <Account />}
          {page === 'about' && <About />}
          {page === 'settings' && <Settings />}
          {page === 'project' && <ProjectSettings />}
        </main>
        </BackContext.Provider>
        </div>
      </div>
      {phone ? (
        <PhoneTabs page={page} menuOpen={menuOpen} setMenuOpen={setMenuOpen} />
      ) : (
        <StatusBar admin={session.admin.email} key={`${env}:${round}`} />
      )}
      <FloatingSql />
      <RailTip />
      <CommandPalette />
      <FeedbackHost />
    </div>
  );
}
