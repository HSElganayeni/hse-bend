// The dashboard inside the HSE BEnd app (desktop and phone).
// The app adds `window.hseApp` before the page loads. In a normal browser it isn't there and
// nothing below changes anything.
import { toast } from './ui/feedback';

type HseApp = { servers: () => void; titlebar?: boolean };

const app = (): HseApp | undefined => {
  const a = (window as unknown as { hseApp?: HseApp }).hseApp;
  return a && typeof a.servers === 'function' ? a : undefined;
};

/** True inside the app. */
export const inApp = (): boolean => !!app();

/** The Mac app draws no title bar: the page leaves room for the window buttons and is dragged by its gaps. */
export const appTitlebar = (): boolean => !!app()?.titlebar;

/** Back to the app's list of servers. */
export const openServers = (): void => app()?.servers();

/** Run once at start: app look and the app's "file saved" notes. */
export function startAppShell(): void {
  if (!inApp()) return;
  document.documentElement.classList.add('in-app');
  if (appTitlebar()) document.documentElement.classList.add('hse-titlebar');
  // tells the app this dashboard makes room for its window buttons itself (older ones get a plain strip)
  document.documentElement.dataset.hseTitlebar = '1';
  // The app saves downloads itself and says where (detail: { file, ok })
  window.addEventListener('hse-app:download', (e) => {
    const d = (e as CustomEvent<{ file?: unknown; ok?: unknown }>).detail ?? {};
    const file = typeof d.file === 'string' ? d.file : 'the file';
    if (d.ok === false) toast(`Couldn't save ${file}`, 'bad');
    else toast(`Saved to Downloads: ${file}`);
  });
}
