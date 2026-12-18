// Email goes through HSE Auth, which holds the SMTP settings (Authentication → Emails).
import { config } from '../config.js';
import { envHeader } from '../db.js';
import { call, networkError, type Result } from './http.js';

// Domains that can never receive mail (RFC 2606 / 6761): fail at once instead of bouncing.
const RESERVED = /(\.(invalid|test|example|localhost|local)|@(example\.(com|net|org)|localhost))$/i;

export async function sendEmail(to: string, c: { subject: string; html?: string | null; text?: string | null }): Promise<Result> {
  if (RESERVED.test(to)) return { kind: 'failed', error: "This address can't receive email (reserved domain)" };
  try {
    const r = await call(`${config.authUrl}/admin/email`, {
      headers: { 'x-hse-internal-key': config.internalEmailKey, 'content-type': 'application/json', ...envHeader() },
      body: JSON.stringify({ to, subject: c.subject, html: c.html ?? null, text: c.text ?? null }),
    });
    if (r.status === 200 && r.json?.ok) return { kind: 'sent', providerId: r.json.id || undefined };
    if (r.status === 200) return { kind: 'retry', error: `Mail server: ${r.json?.error ?? 'failed'}` };
    if (r.status >= 500) return { kind: 'retry', error: `HSE Auth: HTTP ${r.status}` };
    return { kind: 'failed', error: `Email refused: ${r.json?.msg ?? r.json?.error ?? r.status}` };
  } catch (e) {
    return networkError(e);
  }
}
