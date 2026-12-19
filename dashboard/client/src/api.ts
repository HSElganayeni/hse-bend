// Tiny API client. Every write sends X-HSE-Request (CSRF protection).
export class ApiError extends Error {
  constructor(public status: number, message: string, public detail?: string | null) {
    super(message);
  }
}

// The project environment picked in the menu (docs/TECHNICAL.md): '' = the first project's production.
const PROJECT_KEY = 'hse-project';
export const currentEnvRef = (): string => localStorage.getItem(PROJECT_KEY) ?? '';
/** Tells the screens the environment changed (they load its data again; no page reload). */
export const ENV_EVENT = 'hse:env';
/** Switches the dashboard to another project environment: the frame stays, the pages load the new data. */
export function switchEnv(ref: string, page = '#overview'): void {
  if (ref) localStorage.setItem(PROJECT_KEY, ref);
  else localStorage.removeItem(PROJECT_KEY);
  if (window.location.hash !== page) window.location.hash = page;
  window.dispatchEvent(new Event(ENV_EVENT)); // after the hash: the screen opens the new page once, with the new data
}
/** The header that sends a request to the picked environment (every direct fetch must add it). */
export const envHeaders = (): Record<string, string> => (currentEnvRef() ? { 'X-HSE-Project': currentEnvRef() } : {});
/** For links the browser opens itself (downloads): they can't carry the header. */
export const envQuery = (): string => (currentEnvRef() ? `&hse_project=${encodeURIComponent(currentEnvRef())}` : '');

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const env = currentEnvRef();
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(method !== 'GET' ? { 'X-HSE-Request': '1' } : {}),
      ...envHeaders(),
    },
    body: body !== undefined ? JSON.stringify(body) : method !== 'GET' ? '{}' : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== '/api/login') window.dispatchEvent(new Event('hse:signed-out'));
    // The picked environment no longer exists: back to the first project (unless already moved on).
    if (res.status === 404 && env && env === currentEnvRef() && String(data.error ?? '').startsWith('Project not found')) switchEnv('');
    throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`, data.detail);
  }
  if (method !== 'GET') window.dispatchEvent(new Event('hse:saved')); // nothing unsaved any more (ui/unsaved.ts)
  return data as T;
}

export const api = {
  get: <T>(p: string) => request<T>('GET', p),
  post: <T>(p: string, b?: unknown) => request<T>('POST', p, b ?? {}),
  put: <T>(p: string, b?: unknown) => request<T>('PUT', p, b ?? {}),
  patch: <T>(p: string, b?: unknown) => request<T>('PATCH', p, b ?? {}),
  del: <T>(p: string, b?: unknown) => request<T>('DELETE', p, b ?? {}),
};

export const enc = encodeURIComponent;

export function show(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
