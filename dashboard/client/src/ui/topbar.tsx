// The small bar above the page: Refresh, Update, Donate, About. In the Mac app it is also
// where the window is dragged from.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { IconDownload, IconHeart, IconInfo, IconRefresh } from './icons';
import { toast } from './feedback';
import { DONATE_URL } from './brand';

/** onRefresh: loads the open page again (fresh data for the open project), without reloading the window.
 */
export function TopBar({ page, onRefresh }: { page: string; onRefresh: () => void }) {
  const [newer, setNewer] = useState<string | null>(null); // a newer HSE - BEnd version
  useEffect(() => {
    api
      .get<{ available: boolean; latest: string | null }>('/api/updates')
      .then((u) => setNewer(u.available ? u.latest : null))
      .catch(() => undefined);
  }, []);
  return (
    <header className="topbar" data-tauri-drag-region>
      <button className="tb-item" title="Refresh: load this page's data again" onClick={onRefresh}>
        <IconRefresh size={14} />
        <span className="tb-label">Refresh</span>
      </button>
      <a className={`tb-item${newer ? ' warn' : ''}`} href="#about" title={newer ? `Version ${newer} is available: how to update` : 'Check for updates'}>
        <IconDownload size={14} />
        <span className="tb-label">{newer ? `Update to ${newer}` : 'Updates'}</span>
      </a>
      {DONATE_URL ? (
        <a className="tb-item" href={DONATE_URL} target="_blank" rel="noopener noreferrer" title="Support the project">
          <IconHeart size={14} />
          <span className="tb-label">Donate</span>
        </a>
      ) : (
        <button className="tb-item" title="Support the project" onClick={() => toast('Donations open soon.')}>
          <IconHeart size={14} />
          <span className="tb-label">Donate</span>
        </button>
      )}
      <a className={`tb-item${page === 'about' ? ' active' : ''}`} href="#about" aria-current={page === 'about' ? 'page' : undefined}>
        <IconInfo size={14} />
        <span className="tb-label">About</span>
      </a>
    </header>
  );
}
