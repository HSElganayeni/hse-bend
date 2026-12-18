// WhatsApp Cloud API (Meta): approved templates, or plain text inside the 24-hour customer window.
import type { Settings } from '../settings.js';
import { call, networkError, transient, type Result } from './http.js';

export async function sendWhatsapp(
  s: Settings,
  phone: string,
  c: { template?: string; language?: string; params?: string[]; text?: string },
): Promise<Result> {
  const w = s.whatsapp;
  if (!w) return { kind: 'failed', error: 'WhatsApp is not set up (Messaging → WhatsApp)' };
  const base = s.dev.whatsapp ?? 'https://graph.facebook.com';
  const body = c.template
    ? {
        messaging_product: 'whatsapp',
        to: phone,
        type: 'template',
        template: {
          name: c.template,
          language: { code: c.language ?? 'en' },
          ...(c.params?.length
            ? { components: [{ type: 'body', parameters: c.params.map((t) => ({ type: 'text', text: String(t) })) }] }
            : {}),
        },
      }
    : { messaging_product: 'whatsapp', to: phone, type: 'text', text: { body: c.text ?? '' } };
  try {
    const r = await call(`${base}/${encodeURIComponent(w.version)}/${encodeURIComponent(w.phoneNumberId)}/messages`, {
      headers: { authorization: `Bearer ${w.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const id = r.json?.messages?.[0]?.id;
    if (r.status === 200 && id) return { kind: 'sent', providerId: id };
    const err = r.json?.error;
    const text = `WhatsApp: ${err?.message ?? `HTTP ${r.status}`}${err?.code ? ` (code ${err.code})` : ''}`.slice(0, 300);
    // 4 / 80007 / 130429 / 131048 / 131056 = rate limits; 131000 / 1 / 2 = temporary errors
    if (transient(r.status) || [1, 2, 4, 80007, 130429, 131000, 131048, 131056].includes(Number(err?.code)))
      return { kind: 'retry', error: text };
    return { kind: 'failed', error: text };
  } catch (e) {
    return networkError(e);
  }
}
