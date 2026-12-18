// HSE Auth — configuration (all from environment, validated at startup)

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v === 'true';
}

function int(name: string, fallback: number): number {
  const v = process.env[name];
  const n = v ? Number.parseInt(v, 10) : fallback;
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Invalid number for ${name}`);
  return n;
}

const env = process.env.HSE_ENV ?? 'development';

export const config = {
  env,
  isProduction: env === 'production',
  port: int('PORT', 9999),
  databaseUrl: required('DATABASE_URL'),

  jwtSecret: required('JWT_SECRET'),
  jwtExpiry: int('JWT_EXPIRY', 3600), // seconds
  // Lets the messaging service send emails without holding the service key.
  internalEmailKey: process.env.INTERNAL_EMAIL_KEY ?? '',
  refreshTokenTtlDays: int('REFRESH_TOKEN_TTL_DAYS', 30),

  apiExternalUrl: required('API_EXTERNAL_URL').replace(/\/$/, ''),
  siteUrl: required('SITE_URL').replace(/\/$/, ''),
  additionalRedirectUrls: (process.env.ADDITIONAL_REDIRECT_URLS ?? '')
    .split(',')
    .map((s) => s.trim().replace(/\/$/, ''))
    .filter(Boolean),

  valkeyUrl: process.env.VALKEY_URL ?? '',

  requireEmailConfirm: bool('REQUIRE_EMAIL_CONFIRM', true),
  disableSignup: bool('DISABLE_SIGNUP', false),
  minPasswordLength: int('MIN_PASSWORD_LENGTH', 8),

  mailer: {
    mode: (process.env.MAILER_MODE ?? 'log') as 'log' | 'smtp',
    host: process.env.SMTP_HOST ?? '',
    port: int('SMTP_PORT', 587),
    secure: bool('SMTP_SECURE', false),
    user: process.env.SMTP_USER ?? '',
    pass: process.env.SMTP_PASS ?? '',
    from: process.env.SMTP_FROM ?? '',
  },
};

// ---- Safety checks: refuse to start with unsafe settings ----
if (config.jwtSecret.length < 32) {
  throw new Error('JWT_SECRET must be at least 32 characters');
}
if (config.minPasswordLength < 8) {
  throw new Error('MIN_PASSWORD_LENGTH must be at least 8');
}
if (config.mailer.mode === 'smtp') {
  for (const k of ['host', 'from'] as const) {
    if (!config.mailer[k]) throw new Error(`SMTP_${k.toUpperCase()} is required when MAILER_MODE=smtp`);
  }
}
if (config.isProduction) {
  if (!config.apiExternalUrl.startsWith('https://') || !config.siteUrl.startsWith('https://')) {
    throw new Error('Production requires https:// for API_EXTERNAL_URL and SITE_URL');
  }
}
