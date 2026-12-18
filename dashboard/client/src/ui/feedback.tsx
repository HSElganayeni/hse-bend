// In-app confirm / text-input dialogs and toasts (instead of the browser's pop-ups).
// Call confirm() / promptText() / toast() from anywhere; <FeedbackHost /> renders them.
import { useEffect, useRef, useState } from 'react';
import { IconAlertCircle, IconCheckCircle, IconInfo } from './icons';

type Tone = 'ok' | 'bad' | 'info';
interface Toast {
  id: number;
  text: string;
  tone: Tone;
}
interface Dialog {
  message: string;
  detail?: string;
  confirmLabel: string;
  danger: boolean;
  input?: { placeholder?: string; mustEqual?: string };
  resolve: (v: string | null) => void;
}

let pushToast: ((t: Toast) => void) | null = null;
let openDialog: ((d: Dialog) => void) | null = null;
let nextId = 1;

export function toast(text: string, tone: Tone = 'ok'): void {
  pushToast?.({ id: nextId++, text, tone });
}

const DANGER = /^(delete|remove|turn off|take|empty|make a new|reset)\b/i;
const LABELS: [RegExp, string][] = [
  [/^delete/i, 'Delete'],
  [/^remove/i, 'Remove'],
  [/^turn off/i, 'Turn off'],
  [/^take .*offline/i, 'Take offline'],
  [/^make version/i, 'Make live'],
  [/^make a new secret/i, 'Make new secret'],
];
const labelFor = (m: string) => LABELS.find(([re]) => re.test(m))?.[1] ?? 'Confirm';

/** Ask a yes/no question. Optional: the user must type a word (e.g. the name) to confirm. */
export function confirm(message: string, opts: { detail?: string; confirmLabel?: string; typeToConfirm?: string } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    if (!openDialog) return resolve(window.confirm(message));
    openDialog({
      message,
      detail: opts.detail,
      confirmLabel: opts.confirmLabel ?? labelFor(message),
      danger: DANGER.test(message),
      input: opts.typeToConfirm ? { placeholder: opts.typeToConfirm, mustEqual: opts.typeToConfirm } : undefined,
      resolve: (v) => resolve(v !== null),
    });
  });
}

/** Ask for a short text. Resolves to null when cancelled. */
export function promptText(message: string, opts: { placeholder?: string; confirmLabel?: string } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    if (!openDialog) return resolve(window.prompt(message));
    openDialog({ message, confirmLabel: opts.confirmLabel ?? 'OK', danger: false, input: { placeholder: opts.placeholder }, resolve });
  });
}

export function FeedbackHost() {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    pushToast = (t) => {
      setToasts((list) => [...list.slice(-3), t]);
      setTimeout(() => setToasts((list) => list.filter((x) => x.id !== t.id)), t.tone === 'bad' ? 7000 : 3500);
    };
    openDialog = (d) => {
      setValue('');
      setDialog(d);
    };
    return () => {
      pushToast = null;
      openDialog = null;
    };
  }, []);

  useEffect(() => {
    if (!dialog) return;
    setTimeout(() => (dialog.input ? inputRef.current?.focus() : okRef.current?.focus()), 20);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const close = (v: string | null) => {
    dialog?.resolve(v);
    setDialog(null);
  };
  const blocked = !!dialog?.input && (dialog.input.mustEqual ? value !== dialog.input.mustEqual : !value.trim());
  const submit = () => !blocked && close(dialog?.input ? value.trim() : '');

  return (
    <>
      {dialog && (
        <div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && close(null)}>
          <div className="modal dialog" role="alertdialog" aria-modal="true" aria-label={dialog.message}>
            <div className="modal-body">
              <p className="dialog-message">{dialog.message}</p>
              {dialog.detail && <p className="muted small">{dialog.detail}</p>}
              {dialog.input && (
                <>
                  {dialog.input.mustEqual && (
                    <p className="muted small">
                      Type <code>{dialog.input.mustEqual}</code> to confirm.
                    </p>
                  )}
                  <input
                    ref={inputRef}
                    value={value}
                    placeholder={dialog.input.placeholder}
                    onChange={(e) => setValue(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && submit()}
                  />
                </>
              )}
              <div className="modal-actions end">
                <button className="btn ghost" onClick={() => close(null)}>
                  Cancel
                </button>
                <button ref={okRef} className={`btn ${dialog.danger ? 'danger' : 'primary'}`} disabled={blocked} onClick={submit}>
                  {dialog.confirmLabel}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      <div className="toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>
            {t.tone === 'ok' ? <IconCheckCircle size={16} /> : t.tone === 'bad' ? <IconAlertCircle size={16} /> : <IconInfo size={16} />}
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </>
  );
}
