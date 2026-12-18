function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required environment variable: ${name}`);
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 5000),
  databaseUrl: required('DATABASE_URL'),
  jwtSecret: required('JWT_SECRET'),
  s3: {
    endpoint: required('S3_ENDPOINT'),
    accessKey: required('S3_ACCESS_KEY'),
    secretKey: required('S3_SECRET_KEY'),
    bucket: process.env.S3_BUCKET ?? 'hse-storage',
  },
  maxFileSize: Number(process.env.MAX_FILE_SIZE_MB ?? 50) * 1024 * 1024,
  // Uploads are held in memory while they are checked and stored, so only a few run at once.
  maxConcurrentUploads: Math.max(1, Number.parseInt(process.env.MAX_CONCURRENT_UPLOADS ?? '4', 10) || 4),
};

if (config.jwtSecret.length < 32) throw new Error('JWT_SECRET must be at least 32 characters');
