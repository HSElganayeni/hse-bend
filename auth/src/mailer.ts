// Sends auth emails using the SMTP settings and templates from the dashboard.
import nodemailer, { type Transporter } from 'nodemailer';
import { config } from './config.js';
import { getSettings, type SmtpSettings } from './settings.js';
import { render, type TemplateKind, type TemplateVars } from './templates.js';

let transport: { key: string; t: Transporter } | null = null;

function transportFor(s: SmtpSettings): Transporter {
  const key = JSON.stringify([s.host, s.port, s.secure, s.user, s.pass]);
  if (transport?.key !== key) {
    transport = {
      key,
      t: nodemailer.createTransport({
        host: s.host,
        port: s.port,
        secure: s.secure,
        requireTLS: !s.secure, // never send credentials over plain text
        auth: s.user ? { user: s.user, pass: s.pass } : undefined,
      }),
    };
  }
  return transport.t;
}

const htmlToText = (html: string) =>
  html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '$2: $1')
    .replace(/<\/(p|h\d|div|br)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

export async function sendAuthEmail(to: string, kind: TemplateKind, vars: TemplateVars): Promise<void> {
  const s = await getSettings();
  const tpl = s.templates[kind];
  // {{ .Email }} is the account's address (for an email change: the current one), unless given
  const all = { Email: to, ...vars, SiteURL: s.general.site_url };
  const subject = render(tpl.subject, all, false);
  const html = render(tpl.html, all, true);

  if (!s.smtp.host) {
    if (config.isProduction) throw new Error('SMTP is not configured — set it in the dashboard (Authentication → Emails)');
    // Development only: print the email instead of sending it.
    console.log(`\n[HSE Auth · DEV MAILER] ${subject} → ${to}\n${vars.Token ? `code: ${vars.Token}\n` : ''}${vars.ConfirmationURL ?? ''}\n`);
    return;
  }

  await transportFor(s.smtp).sendMail({
    from: s.smtp.from_name ? { name: s.smtp.from_name, address: s.smtp.from } : s.smtp.from,
    to,
    subject,
    html,
    text: htmlToText(html),
  });
}

/** Any email, sent with the same SMTP settings (used by the messaging service for functions / jobs). */
export async function sendCustomEmail(to: string, subject: string, html: string | null, text: string | null): Promise<string> {
  const s = await getSettings();
  if (!s.smtp.host) {
    if (config.isProduction) throw new Error('SMTP is not configured — set it in the dashboard (Authentication → Emails)');
    console.log(`\n[HSE Auth · DEV MAILER] ${subject} → ${to}\n`);
    return 'dev-mailer';
  }
  const info = await transportFor(s.smtp).sendMail({
    from: s.smtp.from_name ? { name: s.smtp.from_name, address: s.smtp.from } : s.smtp.from,
    to,
    subject,
    ...(html ? { html } : {}),
    text: text ?? (html ? htmlToText(html) : ''),
  });
  return String(info.messageId ?? '');
}
