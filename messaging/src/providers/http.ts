import { Agent, request } from 'undici';

// HTTP/2 when the server offers it (Apple requires it), HTTP/1.1 otherwise.
const agent = new Agent({ allowH2: true, connect: { timeout: 10_000 }, headersTimeout: 15_000, bodyTimeout: 15_000 });

export type Result =
  | { kind: 'sent'; providerId?: string }
  | { kind: 'retry'; error: string }
  | { kind: 'failed'; error: string; deadToken?: boolean };

export async function call(
  url: string,
  init: { method?: 'GET' | 'POST'; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string>; json: any; text: string }> {
  const r = await request(url, {
    method: init.method ?? 'POST',
    headers: init.headers,
    body: init.body,
    dispatcher: agent,
    maxRedirections: 0,
  } as Parameters<typeof request>[1]);
  const text = (await r.body.text()).slice(0, 20_000);
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(r.headers)) headers[k] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
  return { status: r.statusCode, headers, json, text };
}

/** Network trouble = try again later. */
export const networkError = (e: unknown): Result => ({ kind: 'retry', error: `network: ${(e as Error).message}`.slice(0, 300) });
export const transient = (status: number) => status === 408 || status === 429 || status >= 500;
