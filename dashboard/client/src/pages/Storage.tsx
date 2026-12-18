import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, copy, enc, envHeaders, envQuery } from '../api';
import { Badge, Empty, ErrorBox, Field, Modal, Skeleton, prettySize } from '../ui/kit';
import { IconArchive, IconClose, IconFile, IconFolder, IconPlus, IconRefresh, IconStorage, IconUpload } from '../ui/icons';
import { confirm, promptText } from '../ui/feedback';
import { ListPane } from '../ui/layout';
import { BackLink } from '../ui/back';

interface Bucket {
  id: string;
  public: boolean;
  file_size_limit: string | null;
  allowed_mime_types: string[] | null;
  created_at: string;
}
interface Item {
  name: string;
  id: string | null;
  updated_at: string | null;
  metadata: { size?: number; mimetype?: string } | null;
}
/** What the dashboard can show in place: pictures, video and sound (anything else is downloaded). */
type Kind = 'image' | 'video' | 'audio';
const kindOf = (it: Item): Kind | null => {
  const t = it.metadata?.mimetype ?? '';
  return t.startsWith('image/') ? 'image' : t.startsWith('video/') ? 'video' : t.startsWith('audio/') ? 'audio' : null;
};
const THUMB_MAX = 5 * 1024 * 1024; // small pictures show a thumbnail in the list; bigger ones only when opened

interface Policy {
  name: string;
  command: string;
  roles: string[] | string;
  using: string | null;
}

const RULES: { id: string; title: string; text: string }[] = [
  { id: 'user_folder', title: 'Users manage their own folder', text: 'Each signed-in user can upload/read/delete only inside a folder named with their user id (e.g. avatars/<user-id>/photo.png).' },
  { id: 'authenticated_read', title: 'Signed-in users can read', text: 'Any signed-in user can download files in this bucket.' },
  { id: 'authenticated_write', title: 'Signed-in users can read & write ⚠', text: '⚠ Careful: anyone who signs up can upload, replace and delete ANY file in this bucket, including other users\' files. For personal files choose "Users manage their own folder".' },
  { id: 'public_read', title: 'Anyone can read (through the API)', text: 'Even signed-out users can download. Tip: a public bucket also gives simple public links.' },
];

const size = (n?: number) => (n === undefined ? '' : prettySize(n));

export function Storage() {
  const [buckets, setBuckets] = useState<Bucket[] | null>(null); // null = still loading
  const [selected, setSelected] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const list = await api.get<Bucket[]>('/api/storage/buckets');
      setBuckets(list);
      setSelected((s) => (s && list.some((b) => b.id === s) ? s : (list[0]?.id ?? null)));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const bucket = buckets?.find((b) => b.id === selected) ?? null;

  return (
    <div className="split">
      <ListPane id="buckets">
        <div className="list-head">
          <span className="list-title">Buckets</span>
          <button className="btn primary small" onClick={() => setCreating(true)}>
            <IconPlus size={14} /> New bucket
          </button>
        </div>
        <ErrorBox error={error} />
        {buckets?.map((b) => (
          <button key={b.id} className={`list-item ${selected === b.id ? 'active' : ''}`} onClick={() => setSelected(b.id)}>
            <span className="with-ico">
              <IconArchive size={15} /> {b.id}
            </span>
            {b.public ? <Badge tone="warn">public</Badge> : <Badge tone="muted">private</Badge>}
          </button>
        ))}
        {!buckets && !error && <Skeleton lines={3} />}
        {buckets?.length === 0 && !error && <p className="muted small pad">No buckets yet.</p>}
      </ListPane>
      <div className="detail-pane">
        {!buckets && !error ? null : bucket ? (
          <BucketView key={bucket.id} bucket={bucket} onChanged={load} />
        ) : (
          <Empty
            icon={<IconStorage size={26} />}
            title="Store files for your apps"
            action={
              <button className="btn primary" onClick={() => setCreating(true)}>
                <IconPlus size={14} /> New bucket
              </button>
            }
          >
            <p className="muted">Buckets hold files like images, documents and videos. Pick one on the left, or make your first.</p>
          </Empty>
        )}
      </div>
      {creating && (
        <BucketForm
          onClose={() => setCreating(false)}
          onSaved={async (name) => {
            setCreating(false);
            await load();
            setSelected(name);
          }}
        />
      )}
    </div>
  );
}

// ======================================================================== bucket
function BucketView({ bucket, onChanged }: { bucket: Bucket; onChanged: () => void }) {
  const [tab, setTab] = useState<'files' | 'rules' | 'settings'>('files');
  return (
    <div className="page">
      <header className="page-head">
        <div>
          <BackLink />
          <h1>{bucket.id}</h1>
          <p className="muted small">
            {bucket.public ? 'Public bucket — anyone with the link can download files' : 'Private bucket — access rules decide who can use files'}
            {bucket.file_size_limit ? ` · max ${size(Number(bucket.file_size_limit))} per file` : ''}
            {bucket.allowed_mime_types?.length ? ` · only ${bucket.allowed_mime_types.join(', ')}` : ''}
          </p>
        </div>
      </header>
      <div className="tabs">
        {(['files', 'rules', 'settings'] as const).map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {t === 'files' ? 'Files' : t === 'rules' ? 'Access rules' : 'Settings'}
          </button>
        ))}
      </div>
      {tab === 'files' && <Files bucket={bucket} />}
      {tab === 'rules' && <Rules bucket={bucket.id} />}
      {tab === 'settings' && <BucketSettings bucket={bucket} onChanged={onChanged} />}
    </div>
  );
}

function Files({ bucket }: { bucket: Bucket }) {
  const [prefix, setPrefix] = useState('');
  const [items, setItems] = useState<Item[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [apiUrl, setApiUrl] = useState('');
  const [viewing, setViewing] = useState<string | null>(null); // name of the file open in the viewer
  const fileInput = useRef<HTMLInputElement>(null);
  const fileUrl = (name: string) => `/api/storage/download?bucket=${enc(bucket.id)}&path=${enc(prefix + name)}${envQuery()}`;

  const load = useCallback(async () => {
    setError(null);
    try {
      const d = await api.post<{ items: Item[] }>('/api/storage/list', { bucket: bucket.id, prefix });
      setItems(d.items.filter((i) => i.name !== '.emptyFolderPlaceholder'));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [bucket.id, prefix]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    api.get<{ apiUrl: string }>('/api/settings').then((s) => setApiUrl(s.apiUrl)).catch(() => {});
  }, []);

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    setError(null);
    for (const file of Array.from(files)) {
      setBusy(`Uploading ${file.name}…`);
      const path = `${prefix}${file.name}`;
      const res = await fetch(
        `/api/storage/upload?bucket=${enc(bucket.id)}&path=${enc(path)}&type=${enc(file.type || 'application/octet-stream')}`,
        {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/octet-stream', 'X-HSE-Request': '1', ...envHeaders() }, // the picked project, not always the first
          body: file,
        },
      );
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        setError(`${file.name}: ${d.error ?? 'upload failed'}`);
        break;
      }
    }
    setBusy(null);
    if (fileInput.current) fileInput.current.value = '';
    load();
  }

  async function newFolder() {
    const name = await promptText('New folder name', { placeholder: 'invoices', confirmLabel: 'Create folder' });
    if (!name) return;
    if (!/^[\w .-]+$/.test(name)) return setError('Folder name: letters, numbers, spaces, . _ -');
    await fetch(`/api/storage/upload?bucket=${enc(bucket.id)}&path=${enc(`${prefix}${name}/.emptyFolderPlaceholder`)}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/octet-stream', 'X-HSE-Request': '1', ...envHeaders() }, // the picked project, not always the first
      body: new Uint8Array(0),
    });
    setPrefix(`${prefix}${name}/`);
  }

  async function remove(item: Item) {
    const isFolder = item.id === null;
    if (isFolder) return setError('To delete a folder, delete the files inside it first.');
    if (!(await confirm(`Delete ${item.name}?`))) return;
    try {
      await api.post('/api/storage/delete', { bucket: bucket.id, paths: [`${prefix}${item.name}`] });
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  const crumbs = prefix.split('/').filter(Boolean);

  return (
    <>
      <div className="toolbar">
        <input ref={fileInput} type="file" multiple hidden onChange={(e) => upload(e.target.files)} />
        <button className="btn primary small" onClick={() => fileInput.current?.click()} disabled={!!busy}>
          <IconUpload size={14} /> Upload files
        </button>
        <button className="btn small" onClick={newFolder}>
          <IconPlus size={14} /> Folder
        </button>
        {busy && <span className="muted small">{busy}</span>}
        <span className="spacer" />
        <button className="icon-btn" onClick={load} title="Refresh" aria-label="Refresh">
          <IconRefresh size={16} />
        </button>
      </div>
      <div className="crumbs">
        <button className="link-btn" onClick={() => setPrefix('')}>
          {bucket.id}
        </button>
        {crumbs.map((c, i) => (
          <span key={i}>
            {' / '}
            <button className="link-btn" onClick={() => setPrefix(`${crumbs.slice(0, i + 1).join('/')}/`)}>
              {c}
            </button>
          </span>
        ))}
      </div>
      <ErrorBox error={error} />
      <div className={`files-split${viewing ? ' with-preview' : ''}`}>
      <div className="files-main">
      <table className="grid">
        <thead>
          <tr>
            <th>Name</th>
            <th>Type</th>
            <th>Size</th>
            <th>Updated</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {items.map((it) => (
            <tr key={it.name} className={viewing === it.name ? 'selected' : undefined}>
              <td>
                {it.id === null ? (
                  <button className="link-btn with-ico" onClick={() => setPrefix(`${prefix}${it.name}/`)}>
                    <IconFolder size={15} /> {it.name}
                  </button>
                ) : (
                  <button className="link-btn with-ico" onClick={() => setViewing(it.name)} title="Show beside the list">
                    {kindOf(it) === 'image' && (it.metadata?.size ?? 0) <= THUMB_MAX ? (
                      <img className="file-thumb" src={fileUrl(it.name)} alt="" loading="lazy" />
                    ) : (
                      <IconFile size={15} className="muted" />
                    )}{' '}
                    {it.name}
                  </button>
                )}
              </td>
              <td className="muted small">{it.metadata?.mimetype ?? (it.id === null ? 'folder' : '')}</td>
              <td className="muted small">{size(it.metadata?.size)}</td>
              <td className="muted small">{it.updated_at ? new Date(it.updated_at).toLocaleString() : ''}</td>
              <td className="right nowrap">
                {it.id !== null && (
                  <>
                    <a className="btn ghost small" href={fileUrl(it.name)}>
                      Download
                    </a>
                    {bucket.public && (
                      <button
                        className="btn ghost small"
                        onClick={() =>
                          copy(
                            `${apiUrl}/storage/v1/object/public/${bucket.id}/${(prefix + it.name).split('/').map(encodeURIComponent).join('/')}`,
                          )
                        }
                      >
                        Copy link
                      </button>
                    )}
                    <button className="btn ghost small danger" onClick={() => remove(it)}>
                      Delete
                    </button>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {items.length === 0 && !error && <p className="muted pad center-text">Empty. Upload files or create a folder.</p>}
      </div>
      {viewing && (
        <Preview
          files={items.filter((i) => i.id !== null)}
          name={viewing}
          url={fileUrl}
          onPick={setViewing}
          onClose={() => setViewing(null)}
        />
      )}
      </div>
    </>
  );
}

/** The file picked in the list, shown beside it: pictures, video and sound play here; ↑ ↓ go through the folder. */
function Preview({ files, name, url, onPick, onClose }: { files: Item[]; name: string; url: (name: string) => string; onPick: (name: string) => void; onClose: () => void }) {
  const i = Math.max(0, files.findIndex((f) => f.name === name));
  const it = files[i];
  const step = useCallback((d: number) => files.length > 1 && onPick(files[(i + d + files.length) % files.length].name), [files, i, onPick]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.target as Element).closest?.('input, textarea, select, [contenteditable]')) return;
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') step(1);
      else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') step(-1);
      else if (e.key === 'Escape') onClose();
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [step, onClose]);
  if (!it) return null;
  const kind = kindOf(it);
  return (
    <aside className="file-preview" aria-label={`Preview of ${it.name}`}>
      <div className="file-preview-head">
        <strong className="rail-ellipsis" title={it.name}>{it.name}</strong>
        <button className="icon-btn" onClick={onClose} aria-label="Close the preview" title="Close (Esc)">
          <IconClose size={16} />
        </button>
      </div>
      <div className="viewer-stage">
        {kind === 'image' && <img key={it.name} src={url(it.name)} alt={it.name} />}
        {kind === 'video' && <video key={it.name} src={url(it.name)} controls />}
        {kind === 'audio' && <audio key={it.name} src={url(it.name)} controls />}
        {!kind && (
          <span className="muted small with-ico">
            <IconFile size={18} /> No preview for this kind of file
          </span>
        )}
      </div>
      <dl className="file-facts small">
        <dt>Type</dt>
        <dd>{it.metadata?.mimetype ?? '—'}</dd>
        <dt>Size</dt>
        <dd>{size(it.metadata?.size)}</dd>
        <dt>Updated</dt>
        <dd>{it.updated_at ? new Date(it.updated_at).toLocaleString() : '—'}</dd>
      </dl>
      <div className="file-preview-foot">
        {files.length > 1 && (
          <>
            <button className="btn small" onClick={() => step(-1)} aria-label="Previous file">↑</button>
            <button className="btn small" onClick={() => step(1)} aria-label="Next file">↓</button>
            <span className="muted small">{i + 1} of {files.length}</span>
          </>
        )}
        <span className="spacer" />
        <a className="btn small" href={url(it.name)}>Download</a>
      </div>
    </aside>
  );
}

function Rules({ bucket }: { bucket: string }) {
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [rule, setRule] = useState('user_folder');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const d = await api.get<{ policies: Policy[] }>('/api/storage/policies');
      setPolicies(d.policies.filter((p) => p.name.startsWith(`${bucket}:`) || (p.using ?? '').includes(`'${bucket}'`)));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [bucket]);

  useEffect(() => {
    load();
  }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setError(null);
    try {
      await fn();
      load();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e));
    }
  }

  return (
    <div className="security">
      <ErrorBox error={error} />
      <p className="muted small">
        Rules decide what your app's users can do with files in this bucket. With no rules, only your server (service key) can
        access them.
      </p>
      {policies.length === 0 && <p className="muted small">No rules yet → private.</p>}
      {policies.map((p) => (
        <div className="policy" key={p.name}>
          <div>
            <b>{p.name}</b>
            <div className="muted small mono">
              {p.command} · {Array.isArray(p.roles) ? p.roles.join(', ') : p.roles}
            </div>
          </div>
          <button
            className="btn ghost small danger"
            onClick={async () => (await confirm(`Remove rule "${p.name}"?`)) && run(() => api.del(`/api/storage/policies/${enc(p.name)}`))}
          >
            Remove
          </button>
        </div>
      ))}
      <h4 className="form-section">Add a rule</h4>
      <div className="add-rule">
        <select value={rule} onChange={(e) => setRule(e.target.value)}>
          {RULES.map((r) => (
            <option key={r.id} value={r.id}>
              {r.title}
            </option>
          ))}
        </select>
        <button className="btn primary small" onClick={() => run(() => api.post('/api/storage/policies', { bucket, template: rule }))}>
          Add rule
        </button>
      </div>
      <p className="muted small">{RULES.find((r) => r.id === rule)?.text}</p>
    </div>
  );
}

function BucketSettings({ bucket, onChanged }: { bucket: Bucket; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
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
    <div className="settings">
      <ErrorBox error={error} />
      <section className="panel">
        <h3>Bucket options</h3>
        <p className="muted small">Visibility, size limit and allowed file types.</p>
        <div>
          <button className="btn small" onClick={() => setEditing(true)}>
            Edit options
          </button>
        </div>
      </section>
      <section className="panel danger-panel">
        <h3>Danger zone</h3>
        <div className="toolbar">
          <button
            className="btn small danger ghost"
            onClick={async () =>
              (await confirm(`Delete ALL files in "${bucket.id}"?`)) && run(() => api.post(`/api/storage/buckets/${enc(bucket.id)}/empty`))
            }
          >
            Empty bucket
          </button>
          <button
            className="btn small danger"
            onClick={async () =>
              (await confirm(`Delete bucket "${bucket.id}"? It must be empty.`)) && run(() => api.del(`/api/storage/buckets/${enc(bucket.id)}`))
            }
          >
            Delete bucket
          </button>
        </div>
      </section>
      {editing && (
        <BucketForm
          bucket={bucket}
          onClose={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            onChanged();
          }}
        />
      )}
    </div>
  );
}

function BucketForm({ bucket, onClose, onSaved }: { bucket?: Bucket; onClose: () => void; onSaved: (name: string) => void }) {
  const [name, setName] = useState(bucket?.id ?? '');
  const [isPublic, setIsPublic] = useState(bucket?.public ?? false);
  const [limit, setLimit] = useState(bucket?.file_size_limit ? String(Number(bucket.file_size_limit) / 1024 / 1024) : '');
  const [mimes, setMimes] = useState(bucket?.allowed_mime_types?.join(', ') ?? '');
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setError(null);
    const body = { name, public: isPublic, fileSizeLimitMb: limit ? Number(limit) : null, mimeTypes: mimes };
    try {
      if (bucket) await api.put(`/api/storage/buckets/${enc(bucket.id)}`, body);
      else await api.post('/api/storage/buckets', body);
      onSaved(name);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <Modal title={bucket ? `Edit ${bucket.id}` : 'Create a bucket'} onClose={onClose}>
      <ErrorBox error={error} />
      {!bucket && (
        <Field label="Name" hint="Lowercase letters, numbers, . _ - (e.g. avatars, invoices)">
          <input value={name} autoFocus onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, '-'))} />
        </Field>
      )}
      <div className="access-options single">
        <label className={`access-option ${!isPublic ? 'active' : ''}`}>
          <input type="radio" checked={!isPublic} onChange={() => setIsPublic(false)} />
          <div>
            <b>Private</b>
            <div className="muted small">Access rules decide who can use files. Best for user documents.</div>
          </div>
        </label>
        <label className={`access-option ${isPublic ? 'active' : ''}`}>
          <input type="radio" checked={isPublic} onChange={() => setIsPublic(true)} />
          <div>
            <b>Public</b>
            <div className="muted small">Anyone with the link can download. Good for product images, logos.</div>
          </div>
        </label>
      </div>
      <Field label="Max file size (MB)" hint="Leave empty for the server default (50 MB)">
        <input type="number" min="0" step="0.5" value={limit} onChange={(e) => setLimit(e.target.value)} />
      </Field>
      <Field label="Allowed file types" hint="Comma separated, e.g. image/*, application/pdf — empty = any">
        <input value={mimes} onChange={(e) => setMimes(e.target.value)} placeholder="image/*" />
      </Field>
      <div className="modal-actions">
        <span className="spacer" />
        <button className="btn" onClick={onClose}>
          Cancel
        </button>
        <button className="btn primary" onClick={save} disabled={!name}>
          {bucket ? 'Save' : 'Create bucket'}
        </button>
      </div>
    </Modal>
  );
}
