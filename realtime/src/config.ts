function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}
const num = (name: string, def: number) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
};

export const config = {
  port: num('PORT', 4000),
  databaseUrl: required('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'),
  production: process.env.HSE_ENV === 'production',
  // Private channels only (public channels refused) — like Supabase's "allow public access" off.
  // REALTIME_PRIVATE_ONLY=true forces it; otherwise the dashboard switch (realtime.settings) decides.
  privateOnlyForced: process.env.REALTIME_PRIVATE_ONLY === 'true',
  privateOnly: process.env.REALTIME_PRIVATE_ONLY === 'true',
  dbPool: num('REALTIME_DB_POOL', 10),
  maxConnections: num('REALTIME_MAX_CONNECTIONS', 5000),
  maxChannelsPerConnection: 100,
  maxBindingsPerChannel: 100,
  maxMessageBytes: 256 * 1024, // one websocket frame
  maxPresenceBytes: 10 * 1024, // one tracked presence
  maxChangeBytes: 1024 * 1024, // bigger rows are sent without their values
  // Per connection: messages per second (broadcast + presence + joins), burst = 2x
  messagesPerSecond: num('REALTIME_MESSAGES_PER_SECOND', 100),
  idleTimeoutMs: 60_000, // no heartbeat for this long = connection closed
};
