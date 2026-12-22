import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { IconClose, IconDock, IconFloat, IconSql } from './icons';
import { SqlEditor } from '../pages/SqlEditor';

// ---------------------------------------------------------------- remembered settings
/** A value kept in this browser (falls back to memory if storage is unavailable). */
export function useStored<T>(key: string, initial: T): [T, (v: T) => void] {
  const full = `hse:${key}`;
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(full);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const save = useCallback(
    (v: T) => {
      setValue(v);
      try {
        localStorage.setItem(full, JSON.stringify(v));
      } catch {
        /* private mode etc. */
      }
    },
    [full],
  );
  return [value, save];
}

// ---------------------------------------------------------------- phones
// Phones, upright tablets and narrow windows get the phone layout: tabs at the bottom, one thing per screen.
const PHONE = '(max-width: 900px)';
export function usePhone(): boolean {
  const [phone, setPhone] = useState(() => window.matchMedia(PHONE).matches);
  useEffect(() => {
    const m = window.matchMedia(PHONE);
    const on = () => setPhone(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return phone;
}

/** Phones: go from the list to what was picked (true), or back to the list (false). */
export const showDetail = (open: boolean) => window.dispatchEvent(new CustomEvent('hse:detail', { detail: open }));

const wasOpen = new Map<string, boolean>(); // per page: Refresh and the tabs come back to the same screen
/**
 * A list beside what is picked in it. On phones they are two screens: the list, then the picked thing,
 * with Back in the header (App.tsx hears `hse:detail-state`).
 */
export function Split({ children }: { children: ReactNode }) {
  const deep = () => window.location.hash.split('/').length > 1; // a link straight to something inside the page
  const page = useRef(window.location.hash.split('/')[0]!).current;
  const [open, setOpen] = useState(() => deep() || !!wasOpen.get(page));
  useEffect(() => {
    const on = (e: Event) => {
      const v = (e as CustomEvent<boolean>).detail;
      setOpen(v);
      if (!v && deep()) history.replaceState(null, '', page); // the address follows, so Refresh stays on the list
    };
    const onHash = () => deep() && setOpen(true);
    window.addEventListener('hse:detail', on);
    window.addEventListener('hashchange', onHash);
    return () => {
      window.removeEventListener('hse:detail', on);
      window.removeEventListener('hashchange', onHash);
    };
  }, []);
  // the picked thing starts at its top; Back returns to where the list was
  const box = useRef<HTMLDivElement>(null);
  const listTop = useRef(0);
  const scroller = () => (window.matchMedia(PHONE).matches ? box.current?.closest('.content') : null);
  useLayoutEffect(() => {
    scroller()?.scrollTo(0, open ? 0 : listTop.current);
  }, [open]);
  useEffect(() => {
    wasOpen.set(page, open);
    const tell = (v: boolean) => window.dispatchEvent(new CustomEvent('hse:detail-state', { detail: v }));
    tell(open);
    return () => void tell(false);
  }, [open, page]);
  return (
    <div
      ref={box}
      className={`split ${open ? 'show-detail' : 'show-list'}`}
      onClickCapture={() => {
        if (!open) listTop.current = scroller()?.scrollTop ?? 0;
      }}
      onClick={(e) => (e.target as Element).closest('.list-pane .list-item') && setOpen(true)}
    >
      {children}
    </div>
  );
}

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Calls onMove with the pointer delta while dragging; returns the pointerdown handler. */
export function useDrag(onMove: (dx: number, dy: number) => void, onEnd?: () => void) {
  return (e: React.PointerEvent) => {
    e.preventDefault();
    const sx = e.clientX;
    const sy = e.clientY;
    const move = (ev: PointerEvent) => onMove(ev.clientX - sx, ev.clientY - sy);
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.classList.remove('dragging');
      onEnd?.();
    };
    document.body.classList.add('dragging');
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };
}

// ---------------------------------------------------------------- resizable list panel
/** The left list (tables, buckets, functions…): drag its right edge to resize; width is remembered. */
export function ListPane({ id, children, min = 180, max = 560, initial = 240 }: { id: string; children: ReactNode; min?: number; max?: number; initial?: number }) {
  const [width, setWidth] = useStored<number>(`pane:${id}`, initial);
  const [live, setLive] = useState<number | null>(null);
  const start = useRef(width);
  const latest = useRef(width);
  const onDown = useDrag(
    (dx) => {
      latest.current = clamp(start.current + dx, min, max);
      setLive(latest.current);
    },
    () => {
      setWidth(latest.current);
      setLive(null);
    },
  );
  // Remember where the list was scrolled. Lists load after mount, so keep trying to restore for a moment
  // (until the content is tall enough or the user scrolls themselves).
  const paneRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = paneRef.current;
    if (!el) return;
    const key = `hse:scroll:${id}`;
    let target = 0;
    try {
      target = Number(localStorage.getItem(key)) || 0;
    } catch {
      /* storage blocked */
    }
    let tries = 0;
    let userMoved = false;
    let ours = false;
    const restore = () => {
      if (userMoved || !target) return;
      ours = true;
      el.scrollTop = target;
      if (Math.abs(el.scrollTop - target) > 2 && tries++ < 30) timer = window.setTimeout(restore, 50);
    };
    let timer = window.setTimeout(restore, 0);
    let save = 0;
    const onScroll = () => {
      if (ours) ours = false;
      else userMoved = true;
      window.clearTimeout(save);
      save = window.setTimeout(() => {
        try {
          localStorage.setItem(key, String(Math.round(el.scrollTop)));
        } catch {
          /* storage blocked */
        }
      }, 150);
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.clearTimeout(timer);
      window.clearTimeout(save);
      el.removeEventListener('scroll', onScroll);
    };
  }, [id]);
  return (
    <div className="list-pane-wrap" style={{ width: live ?? width }}>
      <div className="list-pane" ref={paneRef}>
        {children}
      </div>
      <div
        className="pane-resizer"
        title="Drag to resize · double-click to reset"
        onPointerDown={(e) => {
          start.current = width;
          latest.current = width;
          onDown(e);
        }}
        onDoubleClick={() => setWidth(initial)}
      />
    </div>
  );
}

// ---------------------------------------------------------------- SQL editor (floating or docked)
/**
 * The SQL editor above whatever page is open: a window in the bottom-right corner, or docked along
 * the bottom. The SQL button in the left rail (or Ctrl/⌘ + `) opens and closes it, so nothing floats
 * over the page while it's closed.
 * Drag the corner (window) or the top edge (docked) to resize. It stays mounted while hidden, so the
 * query and results are still there next time.
 */
export function FloatingSql() {
  const [open, setOpen] = useStored<boolean>('sql:open', false);
  const [mode, setMode] = useStored<'float' | 'dock'>('sql:mode', 'float');
  const [size, setSize] = useStored<{ w: number; h: number }>('sql:size', { w: 720, h: 460 });
  const [dockH, setDockH] = useStored<number>('sql:dock-h', 320);
  const [live, setLive] = useState<{ w: number; h: number } | null>(null);
  const [liveDock, setLiveDock] = useState<number | null>(null);
  const start = useRef(size);
  const latest = useRef(size);
  const startDock = useRef(dockH);
  const latestDock = useRef(dockH);
  const maxW = () => window.innerWidth - 100;
  const maxH = () => window.innerHeight - 110;
  const onDown = useDrag(
    (dx, dy) => {
      latest.current = { w: clamp(start.current.w - dx, 380, maxW()), h: clamp(start.current.h - dy, 240, maxH()) };
      setLive(latest.current);
    },
    () => {
      setSize(latest.current);
      setLive(null);
    },
  );
  const onDockDown = useDrag(
    (_dx, dy) => {
      latestDock.current = clamp(startDock.current - dy, 180, window.innerHeight - 140);
      setLiveDock(latestDock.current);
    },
    () => {
      setDockH(latestDock.current);
      setLiveDock(null);
    },
  );

  // The command palette and the rail button open it too; Ctrl/⌘ + ` toggles it.
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('hse:sql-state', { detail: open }));
  }, [open]);
  useEffect(() => {
    const t = () => setOpen(!open);
    window.addEventListener('hse:sql-toggle', t);
    return () => window.removeEventListener('hse:sql-toggle', t);
  }, [open, setOpen]);
  useEffect(() => {
    const o = () => setOpen(true);
    const shut = () => setOpen(false);
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.code === 'Backquote') {
        e.preventDefault();
        setOpen(!open);
      }
    };
    window.addEventListener('hse:sql-open', o);
    window.addEventListener('hse:sql-close', shut);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('hse:sql-open', o);
      window.removeEventListener('hse:sql-close', shut);
      window.removeEventListener('keydown', key);
    };
  }, [open, setOpen]);

  // Hash links to the old page (#sql) open the window instead.
  useEffect(() => {
    const check = () => {
      if (window.location.hash === '#sql') {
        setOpen(true);
        window.location.hash = '#overview';
      }
    };
    check();
    window.addEventListener('hashchange', check);
    return () => window.removeEventListener('hashchange', check);
  }, [setOpen]);

  // Docked: leave room under the page so nothing is hidden behind it.
  useEffect(() => {
    const h = open && mode === 'dock' ? (liveDock ?? dockH) + 8 : 0;
    document.documentElement.style.setProperty('--sql-dock', `${h}px`);
  }, [open, mode, dockH, liveDock]);

  const s = live ?? size;
  const w = Math.min(s.w, maxW());
  const h = Math.min(s.h, maxH());
  const docked = mode === 'dock';
  const style = docked ? { height: liveDock ?? dockH } : { width: w, height: h };
  return (
    <>
      <div className={`sql-float ${docked ? 'docked' : ''}`} style={{ ...style, display: open ? 'flex' : 'none' }} role="dialog" aria-label="SQL editor">
        {docked ? (
          <div
            className="sql-dock-resizer"
            title="Drag to resize"
            onPointerDown={(e) => {
              startDock.current = liveDock ?? dockH;
              latestDock.current = startDock.current;
              onDockDown(e);
            }}
          />
        ) : (
          <div
            className="sql-float-resizer"
            title="Drag to resize"
            onPointerDown={(e) => {
              start.current = { w, h };
              latest.current = { w, h };
              onDown(e);
            }}
          />
        )}
        <div className="sql-float-head">
          <IconSql size={15} />
          <strong>SQL</strong>
          <span className="muted small">runs as the database owner · Ctrl/⌘ + Enter to run</span>
          <span className="spacer" />
          <button className="icon-btn sql-dock-btn" title={docked ? 'Float as a window' : 'Dock at the bottom'} onClick={() => setMode(docked ? 'float' : 'dock')}>
            {docked ? <IconFloat size={16} /> : <IconDock size={16} />}
          </button>
          <button className="icon-btn" title="Hide  (Ctrl/⌘ + `)" onClick={() => setOpen(false)}>
            <IconClose size={16} />
          </button>
        </div>
        <SqlEditor floating />
      </div>
    </>
  );
}

/** The rail's SQL button: lit while the editor is open. */
export function SqlRailButton() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const on = (e: Event) => setOpen((e as CustomEvent<boolean>).detail);
    window.addEventListener('hse:sql-state', on);
    return () => window.removeEventListener('hse:sql-state', on);
  }, []);
  return (
    <button
      className={`rail-btn rail-sql ${open ? 'active' : ''}`}
      data-tip="SQL editor  Ctrl/⌘ `"
      aria-label="SQL editor"
      aria-pressed={open}
      onClick={() => window.dispatchEvent(new Event('hse:sql-toggle'))}
    >
      <IconSql size={18} />
      <span className="rail-label">SQL editor</span>
      <kbd className="rail-label rail-kbd">⌘`</kbd>
    </button>
  );
}

/**
 * The narrow menu's name tips (hover, or keyboard focus). Drawn fixed on the page rather than inside the
 * menu, so the menu can scroll in short windows without cutting them off.
 */
export function RailTip() {
  const [tip, setTip] = useState<{ text: string; top: number; left: number } | null>(null);
  useEffect(() => {
    const show = (e: Event) => {
      const el = (e.target as Element | null)?.closest?.('.rail:not(.wide) [data-tip]');
      const text = el?.getAttribute('data-tip');
      if (!el || !text || (e.type === 'focusin' && !el.matches(':focus-visible'))) return setTip(null);
      const r = el.getBoundingClientRect();
      setTip({ text, top: r.top + r.height / 2, left: r.right + 10 });
    };
    const hide = () => setTip(null);
    document.addEventListener('mouseover', show);
    document.addEventListener('focusin', show);
    document.addEventListener('mousedown', hide);
    document.addEventListener('scroll', hide, true);
    document.documentElement.addEventListener('mouseleave', hide);
    return () => {
      document.removeEventListener('mouseover', show);
      document.removeEventListener('focusin', show);
      document.removeEventListener('mousedown', hide);
      document.removeEventListener('scroll', hide, true);
      document.documentElement.removeEventListener('mouseleave', hide);
    };
  }, []);
  return tip && (
    <div className="rail-tip" style={{ top: tip.top, left: tip.left }} role="tooltip">
      {tip.text}
    </div>
  );
}
