function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 7000),
  databaseUrl: required('DATABASE_URL'),
  gatewayUrl: (process.env.GATEWAY_INTERNAL_URL ?? 'http://gateway:8080').replace(/\/$/, ''),
  serviceKey: required('SERVICE_ROLE_KEY'),
  // other project environments' service keys are derived from it (docs/TECHNICAL.md)
  jwtSecret: required('JWT_SECRET'),
  // Outgoing calls to private / internal addresses are refused (SSRF protection).
  // Only for local development receivers: WEBHOOKS_ALLOW_PRIVATE=true.
  allowPrivate: process.env.WEBHOOKS_ALLOW_PRIVATE === 'true' && process.env.HSE_ENV !== 'production',
  maxResponseBytes: 64 * 1024,
  keepRunsPerJob: 500,
  keepEventsDays: 14,
  // Retry schedule for webhook deliveries (seconds after each failed attempt)
  retryDelays: [10, 30, 120, 600, 1800, 3600],
};
