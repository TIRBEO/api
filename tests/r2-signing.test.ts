/**
 * R2 SigV4 signing (infrastructure/storage/r2).
 *
 * These lock in the two bugs that made every direct upload fail with
 * SignatureDoesNotMatch: the signing key was seeded from an empty buffer instead
 * of "AWS4"+secret, and GET/HEAD omitted the signed x-amz-content-sha256 header.
 * We assert against the canonical AWS SigV4 derivation (recomputed here) rather
 * than live R2, so no network or credentials are needed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';
import { presignPutUrl, putObject, headObject, getObject } from '@/infrastructure/storage/r2';

const sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const hmac = (k: string | Buffer, m: string) => crypto.createHmac('sha256', k).update(m).digest();

// Independent reference implementation of the SigV4 signing-key chain.
function refSigningKey(secret: string, dateOnly: string): Buffer {
  let k = hmac(`AWS4${secret}`, dateOnly);
  k = hmac(k, 'auto');
  k = hmac(k, 's3');
  k = hmac(k, 'aws4_request');
  return k;
}

const CREDS = {
  endpoint: 'https://0b8e2e58ba2b6845d7413edb21cbaca7.r2.cloudflarestorage.com',
  accessKey: 'testaccesskey',
  secretKey: 'testsecretkey',
  bucket: 'tirbeo-media',
};

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response('', { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('presignPutUrl', () => {
  it('produces a URL whose X-Amz-Signature matches the canonical SigV4 derivation', async () => {
    const key = 'avatars/user-1/photo.jpg';
    const url = await presignPutUrl({ ...CREDS, key, contentType: 'image/jpeg', maxBytes: 1024, expiresSec: 300 });
    const u = new URL(url);

    // The browser PUTs to exactly this URL; nothing else may be appended.
    expect(u.pathname).toBe(`/${CREDS.bucket}/${key}`);
    const sig = u.searchParams.get('X-Amz-Signature')!;
    expect(sig).toMatch(/^[0-9a-f]{64}$/);

    // Recompute what R2 will compute: canonical query = all params except the
    // signature, RFC-3986 encoded once, sorted by encoded name.
    const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    const pairs = [...u.searchParams.entries()]
      .filter(([k]) => k !== 'X-Amz-Signature')
      .map(([k, v]) => [enc(k), enc(v)] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const cq = pairs.map(([k, v]) => `${k}=${v}`).join('&');
    const cr = ['PUT', `/${CREDS.bucket}/${key}`, cq, `host:${u.host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
    const dateStr = u.searchParams.get('X-Amz-Date')!;
    const sts = ['AWS4-HMAC-SHA256', dateStr, `${dateStr.slice(0, 8)}/auto/s3/aws4_request`, sha(cr)].join('\n');
    const expected = hmac(refSigningKey(CREDS.secretKey, dateStr.slice(0, 8)), sts).toString('hex');
    expect(sig).toBe(expected);
  });

  it('includes X-Amz-Content-Sha256=UNSIGNED-PAYLOAD and signs only host', async () => {
    const url = await presignPutUrl({ ...CREDS, key: 'posts/x.png', contentType: 'image/png', maxBytes: 10, expiresSec: 300 });
    const q = new URL(url).searchParams;
    expect(q.get('X-Amz-Content-Sha256')).toBe('UNSIGNED-PAYLOAD');
    expect(q.get('X-Amz-SignedHeaders')).toBe('host');
    expect(q.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
  });

  it('clamps expiry into [60, 900]', async () => {
    const low = new URL(await presignPutUrl({ ...CREDS, key: 'a/b.txt', contentType: 'text/plain', maxBytes: 10, expiresSec: 1 })).searchParams.get('X-Amz-Expires');
    const high = new URL(await presignPutUrl({ ...CREDS, key: 'a/b.txt', contentType: 'text/plain', maxBytes: 10, expiresSec: 99999 })).searchParams.get('X-Amz-Expires');
    expect(low).toBe('60');
    expect(high).toBe('900');
  });

  it('rejects traversal / invalid keys', async () => {
    await expect(presignPutUrl({ ...CREDS, key: '../etc/passwd', contentType: 'text/plain', maxBytes: 10, expiresSec: 300 })).rejects.toThrow(/Invalid key/);
    await expect(presignPutUrl({ ...CREDS, key: 'ok`weird$.txt', contentType: 'text/plain', maxBytes: 10, expiresSec: 300 })).rejects.toThrow(/Invalid key/);
  });
});

describe('putObject', () => {
  it('signs with the AWS4-seeded key and sends the payload hash header', async () => {
    const body = Buffer.from('hello r2');
    await putObject({ ...CREDS, key: 'posts/a.txt', body, contentType: 'text/plain' });
    const [, init] = fetchMock.mock.calls[0];
    const auth = (init.headers as Record<string, string>)['Authorization'];
    expect(auth).toMatch(/^AWS4-HMAC-SHA256 Credential=testaccesskey\/\d{8}\/auto\/s3\/aws4_request, SignedHeaders=/);
    // The signature must equal one derived from the correct key chain over the same string-to-sign.
    const ph = sha(body);
    expect(init.headers['x-amz-content-sha256']).toBe(ph);
    const dateStr = init.headers['x-amz-date'];
    const sh = auth.match(/SignedHeaders=([^,]+)/)![1];
    const signedKeys = sh.split(';');
    for (const k of ['content-type', 'x-amz-content-sha256', 'x-amz-date']) {
      expect(signedKeys).toContain(k);
    }
    const headersMap: Record<string, string> = {
      'content-type': 'text/plain',
      'x-amz-content-sha256': ph,
      'x-amz-date': dateStr,
    };
    const ch = signedKeys.map((k) => `${k}:${headersMap[k]}`).join('\n') + '\n';
    const cr = ['PUT', `/${CREDS.bucket}/posts/a.txt`, '', ch, sh, ph].join('\n');
    const sts = ['AWS4-HMAC-SHA256', dateStr, `${dateStr.slice(0, 8)}/auto/s3/aws4_request`, sha(cr)].join('\n');
    const expectedSig = hmac(refSigningKey(CREDS.secretKey, dateStr.slice(0, 8)), sts).toString('hex');
    expect(auth).toContain(`Signature=${expectedSig}`);
  });

  it('throws a sanitized error on failure', async () => {
    fetchMock.mockImplementation(async () => new Response('<Error><Code>AccessDenied</Code><RequestId>secret-req-id</RequestId></Error>', { status: 403 }));
    await expect(putObject({ ...CREDS, key: 'a/b.txt', body: Buffer.from('x'), contentType: 'text/plain' })).rejects.toThrow(/R2 upload failed \(403\)/);
  });
});

describe('headObject / getObject', () => {
  it('signs x-amz-content-sha256 so R2 does not reject with InvalidRequest', async () => {
    fetchMock.mockImplementation(async (_url: string, init: any) =>
      new Response(null, { status: 200, headers: { 'content-length': '42', 'content-type': 'image/png' } })
    );
    const head = await headObject({ ...CREDS, key: 'avatars/a.png' });
    expect(head).toEqual({ size: 42, contentType: 'image/png' });
    const lastInit = fetchMock.mock.calls.at(-1)![1];
    expect(lastInit.headers['x-amz-content-sha256']).toBe('UNSIGNED-PAYLOAD');
    const auth = lastInit.headers['Authorization'] as string;
    expect(auth).toMatch(/SignedHeaders=x-amz-content-sha256;x-amz-date/);
  });

  it('returns null for a missing object', async () => {
    fetchMock.mockImplementation(async () => new Response('', { status: 404 }));
    expect(await headObject({ ...CREDS, key: 'nope' })).toBeNull();
    expect(await getObject({ ...CREDS, key: 'nope' })).toBeNull();
  });
});
