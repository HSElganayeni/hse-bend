import { useEffect, useState, type ReactNode } from 'react';
import { copy } from '../api';
import { IconClose } from './icons';
import { LOGO_URL } from './brand';

export function Modal(props: { title: ReactNode; onClose: () => void; children: ReactNode; wide?: boolean; footer?: ReactNode; className?: string }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props]);
  return (
    <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className={`modal ${props.wide ? 'wide' : ''} ${props.className ?? ''}`} role="dialog" aria-modal="true">
        <div className="modal-head">
          <h3>{props.title}</h3>
          <button className="icon-btn" onClick={props.onClose} aria-label="Close">
            <IconClose size={16} />
          </button>
        </div>
        <div className="modal-body">{props.children}</div>
        {props.footer && <div className="modal-foot">{props.footer}</div>}
      </div>
    </div>
  );
}

export function ErrorBox({ error }: { error: string | null }) {
  if (!error) return null;
  return <div className="error-box">{error}</div>;
}

export function Badge({ tone, children }: { tone: 'ok' | 'warn' | 'bad' | 'muted'; children: ReactNode }) {
  return <span className={`badge ${tone}`}>{children}</span>;
}

export function CopyField({ value, secret }: { value: string; secret?: boolean }) {
  const [done, setDone] = useState(false);
  return (
    <div className="copy-field">
      <code>{secret ? '•'.repeat(24) : value}</code>
      <button
        className="btn small"
        onClick={async () => {
          if (await copy(value)) {
            setDone(true);
            setTimeout(() => setDone(false), 1500);
          }
        }}
      >
        {done ? 'Copied' : 'Copy'}
      </button>
    </div>
  );
}

/** An empty page or list: what it is, and the one thing to do next. */
export function Empty({ title, children, icon, action }: { title: string; children?: ReactNode; icon?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      {icon && <div className="empty-icon">{icon}</div>}
      <h3>{title}</h3>
      {children}
      {action}
    </div>
  );
}

/** Grey placeholder lines while something loads (instead of a blank flash). */
export function Skeleton({ lines = 4, height = 14 }: { lines?: number; height?: number }) {
  return (
    <div className="skeleton" aria-busy="true" aria-label="Loading">
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} style={{ height, width: `${92 - ((i * 17) % 35)}%` }} />
      ))}
    </div>
  );
}

export function Field(props: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      {props.children}
      {props.hint && <span className="field-hint">{props.hint}</span>}
    </label>
  );
}

/** The product the dashboard belongs to (each project shows its own name). */
export const PRODUCT_NAME = 'HSE - BEnd';

export function initials(name?: string): string {
  const n = name?.trim();
  if (!n || n === PRODUCT_NAME) return 'HB';
  return n
    .split(/\s+/)
    .filter((w) => /\p{L}|\p{N}/u.test(w))
    .slice(0, 2)
    .map((w) => [...w.replace(/[^\p{L}\p{N}]/gu, '')][0] ?? '')
    .join('')
    .toUpperCase();
}

/** The product name as in the logo: "HSE" regular, the rest semibold. */
export function ProductName() {
  const [first, ...rest] = PRODUCT_NAME.replace(' - ', ' ').split(' ');
  return (
    <span className="product-name">
      {first} <b>{rest.join(' ')}</b>
    </span>
  );
}

/** Login brand: the product logo and the project's name, with the product name under it. */
export function Brand({ name, big }: { name?: string; big?: boolean }) {
  const project = name?.trim() || PRODUCT_NAME;
  return (
    <div className={`brand ${big ? 'big' : ''}`} title={project}>
      {LOGO_URL ? <img className="logo-img" src={LOGO_URL} alt="" /> : <span className="logo">{initials(project)}</span>}
      <span className="brand-text">
        <span className="brand-name" dir="auto">
          {project}
        </span>
        <span className="brand-sub">
          <ProductName />
        </span>
      </span>
    </div>
  );
}

/** Browser tab title for a project name. */
export function pageTitle(name?: string): string {
  const project = name?.trim();
  return project && project !== PRODUCT_NAME ? `${project} · ${PRODUCT_NAME}` : PRODUCT_NAME;
}

/** Sizes shown the same way everywhere (1 kB = 1024 bytes, like the file-size limits): 903 bytes, 4.2 kB, 10 MB. */
export function prettySize(bytes: number | string | null | undefined): string {
  const n = Number(bytes ?? 0);
  if (!Number.isFinite(n) || n < 1024) return `${Math.max(0, Math.round(n || 0))} bytes`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 ? Math.round(v) : Number(v.toFixed(1))} ${units[i]}`;
}

/** "1 file", "3 files". */
export const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
