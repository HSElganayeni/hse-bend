import { createHash } from 'node:crypto';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 4100),
  databaseUrl: required('DATABASE_URL'),
  // Least privilege: no JWT_SECRET and no service key here. Users are checked by HSE Auth; server
  // code by a hash of the service key (messaging.settings); emails use a narrow key.
  internalEmailKey: required('INTERNAL_EMAIL_KEY'),
  authUrl: (process.env.AUTH_URL ?? 'http://auth:9999').replace(/\/$/, ''),
  production: process.env.HSE_ENV === 'production',
  // Same key derivation as the dashboard, which encrypts the provider secrets.
  secretsKey: createHash('sha256').update(`hse-messaging-secrets:${required('MESSAGING_SECRETS_KEY')}`).digest(),
  // Stand-in providers for tests may only live here (and never in production).
  devEndpointPrefix: process.env.MESSAGING_DEV_ENDPOINT_PREFIX ?? 'http://gateway:8080/functions/v1/',
  concurrency: 10,
  maxAttempts: 5,
  retryDelays: [30, 120, 600, 3600], // seconds after try 1, 2, 3, 4
  keepDays: 30,
};
