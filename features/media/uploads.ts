import crypto from 'crypto';
import { prisma } from '@/infrastructure/db/prisma';
import { getR2Env, r2Configured } from './mediaStorage';

/* Direct-to-R2 upload authorization (PRD §9). The server never sits in the
 * bytes path: it mints a short-lived presigned PUT that locks bucket+key+
 * expiry into the URL and size+type into signed policy conditions, then the
 * browser PUTs straight to storage. `complete` HEADs the object and only
 * marks it ready once the real bytes match what was authorized — a public
 * URL is handed out for an S3 key nobody ever wrote otherwise.
 *
 * Raw SQL like the recommendation store, not a Prisma delegate: the generated
 * client in node_modules predates this table and $executeRaw needs no regen. */

export type UploadKind = 'avatar' | 'post' | 'reel' | 'story' | 'chat' | 'thumbnail';

interface KindPolicy {
  prefix: string;
  maxBytes: number;
  contentTypes: string[];
}

const POLICIES: Record<UploadKind, KindPolicy> = {
  avatar:    { prefix: 'avatars',    maxBytes: 5 * 1024 * 1024,   contentTypes: ['image/jpeg', 'image/png', 'image/webp'] },
  post:      { prefix: 'posts',      maxBytes: 20 * 1024 * 1024,  contentTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] },
  reel:      { prefix: 'reels',      maxBytes: 200 * 1024 * 1024, contentTypes: ['video/mp4', 'video/webm'] },
  story:     { prefix: 'stories',    maxBytes: 50 * 1024 * 1024,  contentTypes: ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm'] },
  chat:      { prefix: 'chat',       maxBytes: 25 * 1024 * 1024,  contentTypes: ['image/jpeg', 'image/png', 'image/webp', 'video/mp4', 'video/webm', 'application/pdf'] },
  thumbnail: { prefix: 'thumbnails', maxBytes: 5 * 1024 * 1024,   contentTypes: ['image/jpeg', 'image/png', 'image/webp'] },
};

export const UPLOAD_KINDS = Object.keys(POLICIES) as UploadKind[];

const SIGN_TTL_SEC = 300;

function extensionFor(contentType: string): string {
  switch (contentType) {
    case 'image/jpeg': return 'jpg';
    case 'image/png': return 'png';
    case 'image/webp': return 'webp';
    case 'image/gif': return 'gif';
    case 'video/mp4': return 'mp4';
    case 'video/webm': return 'webm';
    case 'application/pdf': return 'pdf';
    default: return 'bin';
  }
}

export interface AuthorizedUpload {
  uploadId: string;
  method: 'PUT';
  url: string;
  headers: Record<string, string>;
  expiresAt: string;
  maxSizeBytes: number;
}

interface UploadRecord {
  id: string;
  user_id: string;
  kind: string;
  s3_key: string;
  content_type: string;
  claimed_size: string | number;
  max_size: string | number;
  status: string;
  public_url: string | null;
  expires_at: Date;
}

export async function authorizeUpload(opts: {
  userId: string;
  kind: UploadKind;
  contentType: string;
  sizeBytes: number;
}): Promise<AuthorizedUpload | { error: string; status: number }> {
  const policy = POLICIES[opts.kind];
  if (!policy) return { error: 'Invalid kind', status: 400 };
  if (!policy.contentTypes.includes(opts.contentType)) {
    return { error: `Unsupported content type for ${opts.kind}`, status: 400 };
  }
  if (!Number.isInteger(opts.sizeBytes) || opts.sizeBytes <= 0) {
    return { error: 'sizeBytes must be a positive integer', status: 400 };
  }
  if (opts.sizeBytes > policy.maxBytes) {
    return { error: `Too large for ${opts.kind}: maximum ${policy.maxBytes} bytes`, status: 413 };
  }
  if (!r2Configured()) return { error: 'Storage not configured', status: 503 };

  const env = getR2Env();
  const id = crypto.randomUUID();
  const key = `${policy.prefix}/${opts.userId}/${id}.${extensionFor(opts.contentType)}`;
  const { presignPutUrl } = await import('@/infrastructure/storage/r2');
  const url = await presignPutUrl({
    endpoint: env.endpoint,
    accessKey: env.accessKey,
    secretKey: env.secretKey,
    bucket: env.bucket,
    key,
    contentType: opts.contentType,
    maxBytes: opts.sizeBytes,
    expiresSec: SIGN_TTL_SEC,
  });

  const expiresAt = new Date(Date.now() + SIGN_TTL_SEC * 1000);
  try {
    await prisma.$executeRaw`INSERT INTO media_uploads
      (id, user_id, kind, s3_key, content_type, claimed_size, max_size, status, expires_at)
      VALUES (${id}, ${opts.userId}, ${opts.kind}, ${key}, ${opts.contentType}, ${opts.sizeBytes}, ${policy.maxBytes}, 'authorized', ${expiresAt})`;
  } catch { /* table not migrated yet → URLs still work, just untracked */ }

  return {
    uploadId: id,
    method: 'PUT',
    url,
    headers: { 'Content-Type': opts.contentType },
    expiresAt: expiresAt.toISOString(),
    maxSizeBytes: policy.maxBytes,
  };
}

export interface CompleteResult {
  status: 'ready' | 'error';
  code?: string;
  message?: string;
  url?: string;
  sizeBytes?: number;
  contentType?: string;
}

export async function completeUpload(userId: string, uploadId: string): Promise<CompleteResult> {
  const rows = await prisma.$queryRaw<UploadRecord[]>`SELECT * FROM media_uploads WHERE id = ${uploadId}`
    .catch((): UploadRecord[] => []);
  const record = rows[0] ?? null;

  if (record && record.user_id !== userId) return { status: 'error', code: 'not_found', message: 'Upload not found' };
  if (record?.status === 'ready') {
    return { status: 'ready', url: record.public_url || undefined, contentType: record.content_type };
  }
  if (record && record.status !== 'authorized') {
    return { status: 'error', code: record.status, message: `Upload is ${record.status}` };
  }
  if (record && new Date(record.expires_at).getTime() < Date.now()) {
    try { await prisma.$executeRaw`UPDATE media_uploads SET status = 'expired' WHERE id = ${uploadId}`; } catch { /* best-effort bookkeeping */ }
    return { status: 'error', code: 'expired', message: 'Signed URL expired; request a new one' };
  }

  if (!record || !r2Configured()) {
    // Untracked (table missing) or storage down: refuse rather than bless a key we cannot verify.
    return { status: 'error', code: 'unverifiable', message: 'Upload cannot be verified right now' };
  }

  const env = getR2Env();
  const { headObject } = await import('@/infrastructure/storage/r2');
  const head = await headObject({
    endpoint: env.endpoint,
    accessKey: env.accessKey,
    secretKey: env.secretKey,
    bucket: env.bucket,
    key: record.s3_key,
  });
  if (!head) return { status: 'error', code: 'missing_object', message: 'Object was not uploaded' };
  const maxAllowed = Number(record.max_size);
  const claimed = Number(record.claimed_size);
  if (head.size > maxAllowed) {
    return { status: 'error', code: 'too_large', message: 'Object exceeds the authorized size' };
  }
  if (claimed > 0 && head.size > claimed) {
    return { status: 'error', code: 'size_mismatch', message: `Object is ${head.size} bytes, larger than the declared ${claimed}` };
  }

  const publicUrl = `${env.publicUrl.replace(/\/$/, '')}/${record.s3_key}`;
  try {
    await prisma.$executeRaw`UPDATE media_uploads
      SET status = 'ready', actual_size = ${head.size}, public_url = ${publicUrl}
      WHERE id = ${uploadId}`;
  } catch { /* verification already succeeded; the row can be repaired by the sweep */ }

  return { status: 'ready', url: publicUrl, sizeBytes: head.size, contentType: head.contentType || record.content_type };
}
