import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { NextRequest } from 'next/server';

/* Strangler-fig bridge: the existing handlers are `(request: NextRequest) =>
 * Promise<NextResponse>` — i.e. they read `request.cookies`, `request.nextUrl`
 * and return a Web `Response`. Rather than rewrite ~59k LOC of business logic,
 * Nest controllers wrap them: we rebuild a real NextRequest from the Express
 * request, call the handler unchanged, then pipe its Response back through
 * Express. This keeps auth/cookie/session semantics byte-identical to Vercel. */

export function buildNextRequest(req: ExpressRequest): NextRequest {
  const forwarded = req.headers['x-forwarded-proto'];
  const proto = (Array.isArray(forwarded) ? forwarded[0] : forwarded) || (req.secure ? 'https' : 'http');
  const host = req.headers.host || 'localhost';
  // query lives on req.url (Express normalizes), originalUrl keeps the mount path.
  const search = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
  const url = `${proto}://${host}${req.originalUrl.split('?')[0]}${search}`;

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else headers.set(key, value);
  }

  const method = req.method.toUpperCase();
  const hasBody = method !== 'GET' && method !== 'HEAD';
  // Express has already parsed JSON/urlencoded bodies into req.body; re-serialize
  // so the handler's `await request.json()` sees the same payload. Raw streams
  // (multipart/octet) must set `express.raw` upstream and arrive as Buffer.
  let body: BodyInit | undefined;
  if (hasBody) {
    if (Buffer.isBuffer(req.body)) body = new Uint8Array(req.body);
    else if (typeof req.body === 'string') body = req.body;
    else if (req.body && Object.keys(req.body).length > 0) {
      body = JSON.stringify(req.body);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    } else if (req.body && typeof req.body === 'object') {
      body = JSON.stringify(req.body);
    }
  }

  return new NextRequest(url, { method, headers, body });
}

export async function sendNextResponse(res: ExpressResponse, response: Response): Promise<void> {
  res.status(response.status);
  // Preserve every header including multiple Set-Cookie values (cookie rotation).
  const setCookies: string[] = [];
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'set-cookie') setCookies.push(value);
    else res.setHeader(key, value);
  });
  if (setCookies.length) res.setHeader('Set-Cookie', setCookies);

  const buf = Buffer.from(await response.arrayBuffer());
  res.send(buf);
}

/** One-liner controller helper: run a legacy handler against an Express req/res. */
export async function runHandler(
  handler: (request: NextRequest) => Promise<Response>,
  req: ExpressRequest,
  res: ExpressResponse,
): Promise<void> {
  const nextReq = buildNextRequest(req);
  const response = await handler(nextReq);
  await sendNextResponse(res, response);
}
