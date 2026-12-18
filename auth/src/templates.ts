// Email templates — same variable style as Supabase: {{ .Token }}, {{ .ConfirmationURL }}, …
export type TemplateKind = 'confirmation' | 'recovery' | 'magic_link' | 'mfa_code' | 'reauthentication' | 'email_change';

const wrap = (title: string, body: string) => `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f5f6f8;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#1d2130">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:32px">
<h2 style="margin:0 0 16px;font-size:20px">${title}</h2>
${body}
<p style="margin:24px 0 0;color:#8a93a6;font-size:12px">If you didn't request this, you can ignore this email.</p>
</div></body></html>`;

const code = `<p style="font-size:32px;font-weight:700;letter-spacing:6px;margin:16px 0">{{ .Token }}</p>`;
const button = (label: string) =>
  `<p><a href="{{ .ConfirmationURL }}" style="display:inline-block;background:#3ecf8e;color:#052e1b;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600">${label}</a></p>`;

export const DEFAULT_TEMPLATES: Record<TemplateKind, { subject: string; html: string }> = {
  confirmation: {
    subject: 'Confirm your email',
    html: wrap('Confirm your email', `<p>Enter this code in the app:</p>${code}<p>Or confirm with one click:</p>${button('Confirm email')}`),
  },
  recovery: {
    subject: 'Reset your password',
    html: wrap('Reset your password', `<p>Enter this code in the app:</p>${code}<p>Or continue with one click:</p>${button('Reset password')}`),
  },
  magic_link: {
    subject: 'Your sign-in code',
    html: wrap('Your sign-in code', `<p>Enter this code to sign in:</p>${code}<p>Or sign in with one click:</p>${button('Sign in')}`),
  },
  mfa_code: {
    subject: 'Your verification code',
    html: wrap('Your verification code', `<p>Enter this code to finish signing in:</p>${code}`),
  },
  reauthentication: {
    subject: 'Confirm it\'s you',
    html: wrap('Confirm it\'s you', `<p>Enter this code to confirm the change to your account:</p>${code}`),
  },
  email_change: {
    subject: 'Confirm your new email',
    html: wrap(
      'Confirm the email change',
      `<p>Your account's email is being changed to <b>{{ .NewEmail }}</b>. Enter this code in the app:</p>${code}<p>Or confirm with one click:</p>${button('Confirm change')}`,
    ),
  },
};

export const TEMPLATE_VARIABLES = ['Token', 'ConfirmationURL', 'TokenHash', 'SiteURL', 'Email', 'NewEmail', 'RedirectTo'] as const;
export type TemplateVars = Partial<Record<(typeof TEMPLATE_VARIABLES)[number], string>>;

const escapeHtml = (v: string) =>
  v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Replaces {{ .Name }} placeholders. Values are HTML-escaped (html) or plain (subject). */
export function render(template: string, vars: TemplateVars, html: boolean): string {
  return template.replace(/\{\{\s*\.(\w+)\s*\}\}/g, (_m, name: string) => {
    const v = (vars as Record<string, string | undefined>)[name] ?? '';
    return html ? escapeHtml(v) : v.replace(/[\r\n]/g, ' ');
  });
}
