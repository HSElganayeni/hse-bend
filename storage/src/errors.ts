// Supabase storage error shape: { statusCode, error, message }
export class StorageError extends Error {
  constructor(public status: number, public error: string, message: string) {
    super(message);
  }
}

export const E = {
  noApiKey: () => new StorageError(401, 'Unauthorized', 'No API key found in request'),
  badApiKey: () => new StorageError(401, 'Unauthorized', 'Invalid API key'),
  badJwt: () => new StorageError(400, 'Unauthorized', 'Invalid JWT'),
  forbidden: (m = 'You do not have permission for this action') => new StorageError(403, 'Unauthorized', m),
  rls: () => new StorageError(403, 'Unauthorized', 'new row violates row-level security policy'),
  notFound: (m = 'Object not found') => new StorageError(404, 'not_found', m),
  bucketNotFound: () => new StorageError(404, 'Bucket not found', 'Bucket not found'),
  exists: (m = 'The resource already exists') => new StorageError(409, 'Duplicate', m),
  invalid: (m: string) => new StorageError(400, 'Invalid Input', m),
  tooLarge: () => new StorageError(413, 'Payload too large', 'The object exceeded the maximum allowed size'),
  badMime: (t: string) => new StorageError(415, 'invalid_mime_type', `mime type ${t} is not supported`),
  sessionGone: () => new StorageError(401, 'Unauthorized', 'Session expired or revoked'),
};
