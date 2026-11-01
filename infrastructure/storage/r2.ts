import { createHmac, createHash } from 'crypto';

interface PutObjectParams {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  key: string;
  body: Buffer;
  contentType: string;
}

interface GetObjectParams {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  key: string;
}

const ALLOWED_ENDPOINTS = new Set([
  'https://api.cloudflare.com/client/v4/accounts',
  'https://d1a3744znw0a9b.cloudflare.net',
]);

function validateEndpoint(endpoint: string): string {
  const url = new URL(endpoint);
  if (!ALLOWED_ENDPOINTS.has(url.origin) && !url.hostname.endsWith('.r2.cloudflarestorage.com') && !url.hostname.endsWith('.storage.googleapis.com')) {
    throw new Error('Invalid endpoint');
  }
  return url.origin;
}

export async function putObject(params: PutObjectParams): Promise<void> {
  const { endpoint, accessKey, secretKey, bucket, key, body, contentType } = params;

  const normalizedKey = decodeURIComponent(key).replace(/^\//, '');
  if (!/^[a-zA-Z0-9._\-/]+$/.test(normalizedKey)) {
    throw new Error('Invalid key format');
  }
  if (normalizedKey.includes('..')) {
    throw new Error('Invalid key format');
  }

  const origin = validateEndpoint(endpoint);
  const url = `${origin}/${bucket}/${normalizedKey}`;

  const now = new Date();
  const dateStr = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateOnly = dateStr.slice(0, 8);

  const payloadHash = createHash('sha256').update(body).digest('hex');

  const headers: Record<string, string> = {
    'content-type': contentType,
    'x-amz-date': dateStr,
    'x-amz-content-sha256': payloadHash,
  };

  const signedHeaderKeys = Object.keys(headers).sort();
  const signedHeaders = signedHeaderKeys.join(';');
  const canonicalHeaders = signedHeaderKeys
    .map((k) => `${k}:${headers[k]}`)
    .join('\n') + '\n';

  const canonicalRequest = [
    'PUT',
    `/${bucket}/${normalizedKey}`,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    dateStr,
    `${dateOnly}/auto/s3/aws4_request`,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const signature = createHmac('sha256', signingKey(secretKey, dateOnly))
    .update(stringToSign)
    .digest('hex');

  const authHeader = `AWS4-HMAC-SHA256 Credential=${accessKey}/${dateOnly}/auto/s3/aws4_request, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'x-amz-date': dateStr,
      'x-amz-content-sha256': payloadHash,
      'Authorization': authHeader,
    },
    body: new Uint8Array(body),
  });

  if (!res.ok) {
    const err = await res.text();
    // Sanitize S3 error response — don't leak RequestId, HostId, etc.
    const sanitized = err
      .replace(/<RequestId>[^<]+<\/RequestId>/gi, '')
      .replace(/<HostId>[^<]+<\/HostId>/gi, '')
      .replace(/RequestId:\s*[^\s]+/gi, '')
      .replace(/HostId:\s*[^\s]+/gi, '')
      .trim();
    throw new Error(`R2 upload failed (${res.status}): ${sanitized || 'storage error'}`);
  }
}

const hmacSha256 = (key: string | Buffer, msg: string) =>
  createHmac('sha256', key).update(msg).digest();

/* SigV4 signing key: seed the HMAC chain with "AWS4"+secret as the KEY, then fold
 * date/region/service/terminator. Seeding from an empty buffer (the old reduce)
 * makes every signature wrong — R2 rejects it with SignatureDoesNotMatch even when
 * the canonical request is byte-identical to what it echoes back. */
function signingKey(secretKey: string, dateOnly: string): Buffer {
  let k = hmacSha256(`AWS4${secretKey}`, dateOnly);
  k = hmacSha256(k, 'auto');
  k = hmacSha256(k, 's3');
  k = hmacSha256(k, 'aws4_request');
  return k;
}

export async function presignPutUrl(params: {
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  key: string;
  contentType: string;
  maxBytes: number;
  expiresSec: number;
}): Promise<string> {
  const { endpoint, accessKey, secretKey, bucket, key } = params;

  const normalizedKey = decodeURIComponent(key).replace(/^\//, '');
  if (!/^[a-zA-Z0-9._\-/]+$/.test(normalizedKey) || normalizedKey.includes('..')) {
    throw new Error('Invalid key format');
  }

  const origin = validateEndpoint(endpoint);
  const host = new URL(origin).host;
  const now = new Date();
  const dateStr = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateOnly = dateStr.slice(0, 8);
  const expires = Math.max(60, Math.min(900, Math.floor(params.expiresSec)));

  const canonicalParams: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Content-Sha256': 'UNSIGNED-PAYLOAD',
    'X-Amz-Credential': `${accessKey}/${dateOnly}/auto/s3/aws4_request`,
    'X-Amz-Date': dateStr,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
  };

  // Canonical query string: RFC 3986 percent-encode each name/value once, sort by encoded name.
  const enc = (s: string) =>
    encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  const canonicalQueryString = Object.entries(canonicalParams)
    .map(([k, v]) => [enc(k), enc(v)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const canonicalRequest = [
    'PUT',
    `/${bucket}/${normalizedKey}`,
    canonicalQueryString,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    dateStr,
    `${dateOnly}/auto/s3/aws4_request`,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const signature = createHmac('sha256', signingKey(secretKey, dateOnly))
    .update(stringToSign)
    .digest('hex');

  return `https://${host}/${bucket}/${normalizedKey}?${canonicalQueryString}&X-Amz-Signature=${signature}`;
}

export async function headObject(params: GetObjectParams): Promise<{ size: number; contentType: string } | null> {
  const { endpoint, accessKey, secretKey, bucket, key } = params;

  if (!key || typeof key !== 'string') return null;

  const normalizedKey = decodeURIComponent(key).replace(/^\//, '');
  if (!/^[a-zA-Z0-9._\-/]+$/.test(normalizedKey)) {
    throw new Error('Invalid key format');
  }
  if (normalizedKey.includes('..')) {
    throw new Error('Invalid key format');
  }

  const origin = validateEndpoint(endpoint);
  const url = `${origin}/${bucket}/${normalizedKey}`;

  const now = new Date();
  const dateStr = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateOnly = dateStr.slice(0, 8);

  const headers: Record<string, string> = {
    'x-amz-date': dateStr,
    'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
  };

  const signedHeaderKeys = Object.keys(headers).sort();
  const signedHeaders = signedHeaderKeys.join(';');
  const canonicalHeaders = signedHeaderKeys
    .map((k) => `${k}:${headers[k]}`)
    .join('\n') + '\n';

  const canonicalRequest = [
    'HEAD',
    `/${bucket}/${normalizedKey}`,
    '',
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    dateStr,
    `${dateOnly}/auto/s3/aws4_request`,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const signature = createHmac('sha256', signingKey(secretKey, dateOnly))
    .update(stringToSign)
    .digest('hex');

  const authHeader = `AWS4-HMAC-SHA256 Credential=${accessKey}/${dateOnly}/auto/s3/aws4_request, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(url, {
    method: 'HEAD',
    headers: {
      'x-amz-date': dateStr,
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
      'Authorization': authHeader,
    },
  });

  if (!res.ok) return null;

  return {
    size: Number(res.headers.get('content-length') || 0),
    contentType: res.headers.get('content-type') || 'application/octet-stream',
  };
}

export async function getObject(params: GetObjectParams): Promise<{ data: Buffer; contentType: string } | null> {
  const { endpoint, accessKey, secretKey, bucket, key } = params;

  if (!key || typeof key !== 'string') return null;

  const normalizedKey = decodeURIComponent(key).replace(/^\//, '');
  if (!/^[a-zA-Z0-9._\-/]+$/.test(normalizedKey)) {
    throw new Error('Invalid key format');
  }
  if (normalizedKey.includes('..')) {
    throw new Error('Invalid key format');
  }

  const origin = validateEndpoint(endpoint);
  const url = `${origin}/${bucket}/${normalizedKey}`;

  const now = new Date();
  const dateStr = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateOnly = dateStr.slice(0, 8);

  const headers: Record<string, string> = {
    'x-amz-date': dateStr,
    'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
  };

  const signedHeaderKeys = Object.keys(headers).sort();
  const signedHeaders = signedHeaderKeys.join(';');
  const canonicalHeaders = signedHeaderKeys
    .map((k) => `${k}:${headers[k]}`)
    .join('\n') + '\n';

  const canonicalRequest = [
    'GET',
    `/${bucket}/${normalizedKey}`,
    '',
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    dateStr,
    `${dateOnly}/auto/s3/aws4_request`,
    createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');

  const signature = createHmac('sha256', signingKey(secretKey, dateOnly))
    .update(stringToSign)
    .digest('hex');

  const authHeader = `AWS4-HMAC-SHA256 Credential=${accessKey}/${dateOnly}/auto/s3/aws4_request, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const res = await fetch(url, {
    method: 'GET',
    headers: {
      'x-amz-date': dateStr,
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
      'Authorization': authHeader,
    },
  });

  if (!res.ok) return null;

  const contentType = res.headers.get('content-type') || 'application/octet-stream';
  const data = Buffer.from(await res.arrayBuffer());

  return { data, contentType };
}
