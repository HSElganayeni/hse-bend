import {
  S3Client,
  HeadBucketCommand,
  CreateBucketCommand,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectsCommand,
  CopyObjectCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import type { Readable } from 'node:stream';
import { config } from './config.js';
import { projects } from './db.js';

const s3 = new S3Client({
  endpoint: config.s3.endpoint,
  region: 'us-east-1',
  forcePathStyle: true,
  credentials: { accessKeyId: config.s3.accessKey, secretAccessKey: config.s3.secretKey },
});
const Bucket = config.s3.bucket;

// Files of other project environments live under their own prefix (docs/TECHNICAL.md);
// the first project keeps its existing keys.
export const keyOf = (bucketId: string, name: string) => {
  const env = projects.current();
  return `${env.isDefault ? '' : `_envs/${env.id}/`}${bucketId}/${name}`;
};

export async function ensureBucket(): Promise<void> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket }));
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket }));
  }
}

export async function putObject(key: string, body: Buffer, contentType: string, cacheControl: string) {
  const r = await s3.send(
    new PutObjectCommand({ Bucket, Key: key, Body: body, ContentType: contentType, CacheControl: cacheControl }),
  );
  return { eTag: r.ETag ?? '' };
}

export async function getObject(key: string, range?: string) {
  const r = await s3.send(new GetObjectCommand({ Bucket, Key: key, Range: range }));
  return {
    body: r.Body as Readable,
    contentLength: r.ContentLength,
    contentType: r.ContentType,
    contentRange: r.ContentRange,
    eTag: r.ETag,
    lastModified: r.LastModified,
  };
}

export async function deleteObjects(keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000);
    if (chunk.length) {
      await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: chunk.map((Key) => ({ Key })), Quiet: true } }));
    }
  }
}

export async function copyObject(from: string, to: string): Promise<void> {
  await s3.send(new CopyObjectCommand({ Bucket, Key: to, CopySource: encodeURI(`${Bucket}/${from}`) }));
}

export async function ping(): Promise<boolean> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket }));
    return true;
  } catch {
    return false;
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Removes every file of a deleted project environment (its own prefix only). Returns how many. */
export async function deleteEnvFiles(envId: string): Promise<number> {
  if (!UUID.test(envId)) throw new Error('not an environment id'); // never an empty or partial prefix
  const Prefix = `_envs/${envId}/`;
  let n = 0;
  for (;;) {
    const r = await s3.send(new ListObjectsV2Command({ Bucket, Prefix, MaxKeys: 1000 }));
    const keys = (r.Contents ?? []).map((o) => o.Key!).filter((k) => k.startsWith(Prefix));
    if (!keys.length) return n;
    await deleteObjects(keys);
    n += keys.length;
  }
}
