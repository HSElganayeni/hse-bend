// The phone frame: a clear header that blurs once the page scrolls under it, a floating bar of tabs,
// pull down to refresh, and a swipe from the left edge to go back. Drawn by us, so iPhone and Android look the same.
import { useEffect, useRef, useState, type RefObject } from 'react';
import { showDetail } from './layout';
import { ProjectPill } from './projects';
import { IconChevronLeft, IconMore, IconOverview, IconRefresh, IconStorage, IconTables, IconUsers } from './icons';

const TABS = [
  { id: 'overview', label: 'Home', icon: IconOverview },
  { id: 'tables', label: 'Tables', icon: IconTables },
  { id: 'users', label: 'Users', icon: IconUsers },
  { id: 'storage', label: 'Storage', icon: IconStorage },
];
/** The page's name on phones, if it has its own tab. */
export const tabLabel = (page: string) => TABS.find((t) => t.id === page)?.label;

/** `at` changes with every screen, so the header looks again at what is under it. */
export function PhoneHeader({ main, at, fallbackName, onBack, backName }: { main: RefObject<HTMLElement | null>; at: string; fallbackName?: string; onBack?: () => void; backName?: string }) {
  const [under, setUnder] = useState(false); // something has scrolled under the header
  const [title, setTitle] = useState(''); // the big title, once it is out of sight
  useEffect(() => {
    const el = main.current;
    if (!el) return;
    const look = () => {
      const content = el.querySelector<HTMLElement>('.content');
      if (!content) return;
      setUnder(content.scrollTop > 4);
      const big = [...content.querySelectorAll<HTMLElement>('.phone-title, .page-head h1, .page-head h2, .tv-title strong')].find((x) => x.getClientRects().length);
      const bar = el.parentElement?.parentElement?.querySelector('.phone-bar');
      setTitle(big && bar && content.scrollTop > 4 && big.getBoundingClientRect().bottom < bar.getBoundingClientRect().bottom - 8 ? big.innerText : '');
    };
    look();
    const on = (e: Event) => (e.target as Element).classList?.contains('content') && look();
    el.addEventListener('scroll', on, { capture: true, passive: true });
    return () => el.removeEventListener('scroll', on, { capture: true });
  }, [main, at]);
  return (
    <header className={`phone-bar ${under ? 'under' : ''}`}>
      {onBack && (
        <button className="phone-back" aria-label={`Back to ${backName}`} onClick={onBack}>
          <IconChevronLeft size={22} />
        </button>
      )}
      <strong className={`phone-bar-title ${title ? 'on' : ''}`} aria-hidden="true" dir="auto">
        {title}
      </strong>
      <ProjectPill fallbackName={fallbackName} />
    </header>
  );
}

const closeSql = () => window.dispatchEvent(new Event('hse:sql-close')); // it would cover the page just picked

export function PhoneTabs({ page, menuOpen, setMenuOpen }: { page: string; menuOpen: boolean; setMenuOpen: (v: boolean) => void }) {
  const at = TABS.findIndex((t) => t.id === page);
  const lit = menuOpen || at < 0 ? TABS.length : at;
  return (
    <nav className="phone-tabs" aria-label="Main pages" style={{ '--lit': lit } as React.CSSProperties}>
      {TABS.map((t, i) => (
        <a
          key={t.id}
          href={`#${t.id}`}
          className={lit === i ? 'active' : ''}
          aria-current={at === i ? 'page' : undefined}
          onClick={() => {
            setMenuOpen(false);
            closeSql();
            if (at === i) showDetail(false); // the open tab again: back to its list
          }}
        >
          <t.icon size={22} />
          {t.label}
        </a>
      ))}
      <button className={lit === TABS.length ? 'active' : ''} aria-expanded={menuOpen} onClick={() => (closeSql(), setMenuOpen(!menuOpen))}>
        <IconMore size={22} />
        More
      </button>
    </nav>
  );
}

const PULL = 64; // how far down counts as "refresh"
const EDGE = 28; // a swipe back starts this close to the left edge
/** Pull down to refresh, swipe from the left edge to go back. Returns the spinner to draw. */
export function usePhoneTouch(main: RefObject<HTMLElement | null>, on: boolean, act: { refresh: () => Promise<void>; back?: () => void }) {
  const spin = useRef<HTMLDivElement>(null);
  const latest = useRef(act);
  latest.current = act;
  useEffect(() => {
    const el = main.current;
    if (!on || !el) return;
    let start: { x: number; y: number; edge: boolean; top: boolean } | null = null;
    let mode: 'pull' | 'back' | null = null;
    let d = 0;
    let busy = false;
    const content = () => el.querySelector<HTMLElement>('.content');
    const draw = (c: HTMLElement | null, move: string, settle: boolean) => {
      if (!c) return;
      c.style.transition = settle ? 'transform .22s ease-out' : 'none';
      c.style.transform = move;
      // no leftover transform: popups inside the page are placed by the window
      if (settle) window.setTimeout(() => ((c.style.transform = ''), (c.style.transition = '')), 230);
    };
    const spinner = (px: number, turning = false) => {
      const s = spin.current;
      if (!s) return;
      s.style.opacity = String(Math.min(1, px / PULL));
      s.style.transform = `rotate(${px * 3}deg)`;
      s.classList.toggle('turning', turning);
    };
    const down = (e: TouchEvent) => {
      mode = null;
      d = 0;
      const t = e.touches[0]!;
      const off = busy || e.touches.length > 1 || (e.target as Element).closest('.modal-bg, .popover, .type-panel, textarea');
      start = off ? null : { x: t.clientX, y: t.clientY, edge: t.clientX < EDGE && !!latest.current.back, top: (content()?.scrollTop ?? 1) <= 0 };
    };
    const move = (e: TouchEvent) => {
      if (!start) return;
      const dx = e.touches[0]!.clientX - start.x;
      const dy = e.touches[0]!.clientY - start.y;
      if (!mode) {
        if (!dx && !dy) return;
        if (start.edge && dx > 0 && dx > Math.abs(dy)) mode = 'back';
        else if (start.top && dy > 0 && dy > Math.abs(dx)) mode = 'pull';
        else return void (start = null); // an ordinary scroll
      }
      if (e.cancelable) e.preventDefault();
      if (mode === 'back') {
        d = Math.max(0, dx);
        draw(content(), `translateX(${d}px)`, false);
      } else {
        d = Math.min(PULL * 1.5, Math.max(0, dy) * 0.5); // heavier the further it goes
        draw(content(), `translateY(${d}px)`, false);
        spinner(d);
      }
    };
    const up = async (e: TouchEvent) => {
      if (!mode) return;
      const was = mode;
      const far = e.type === 'touchend' && d > (was === 'pull' ? PULL : 80);
      mode = start = null;
      if (was === 'back') {
        const c = content();
        if (far) {
          if (c) c.style.transform = c.style.transition = '';
          latest.current.back?.();
        } else draw(c, 'none', true);
        return;
      }
      if (!far) {
        draw(content(), 'none', true);
        spinner(0);
        return;
      }
      busy = true;
      spinner(PULL, true);
      draw(content(), 'none', true);
      await Promise.all([latest.current.refresh(), new Promise((r) => setTimeout(r, 600))]);
      spinner(0);
      busy = false;
    };
    el.addEventListener('touchstart', down, { passive: true });
    el.addEventListener('touchmove', move, { passive: false });
    el.addEventListener('touchend', up);
    el.addEventListener('touchcancel', up);
    return () => {
      el.removeEventListener('touchstart', down);
      el.removeEventListener('touchmove', move);
      el.removeEventListener('touchend', up);
      el.removeEventListener('touchcancel', up);
    };
  }, [main, on]);
  return (
    <div className="pull-spin" ref={spin} aria-hidden="true">
      <IconRefresh size={20} />
    </div>
  );
}
