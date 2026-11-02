import type { NextRequest } from 'next/server';
import { buildNextRequest, sendNextResponse } from './next-adapter';
import { ADMIN_LITERAL, ADMIN_PARAMS } from './admin/route-registry';
import { NONADMIN_LITERAL, NONADMIN_PARAMS } from './nonadmin-registry';

/* Generic mounter for existing Next route modules (any prefix). Each module exports
 * GET/POST/... as (request, ctx) => Response; we rebuild a real NextRequest from Express
 * and pipe the returned Response back. Literal paths resolve by exact match; param paths
 * resolve by regex and receive the `{ params }` Promise Next passes. Unknown method -> 405,
 * unknown path -> 404 — mirroring Next's own behaviour. */
export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Handler = (request: NextRequest, ctx?: any) => Promise<Response>;
type RouteModule = Partial<Record<Method, Handler>>;
type ParamKey = string | { name: string; rest?: boolean };
interface ParamEntry { pattern: RegExp; keys: ParamKey[]; module: RouteModule; }

function buildParams(keys: ParamKey[], match: RegExpMatchArray): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  keys.forEach((k, i) => {
    const raw = match[i + 1];
    if (typeof k === 'string') params[k] = decodeURIComponent(raw);
    else params[k.name] = raw ? raw.split('/').map(decodeURIComponent) : [];
  });
  return params;
}

const LITERALS = new Map<string, RouteModule>([...(ADMIN_LITERAL as [string, RouteModule][]), ...NONADMIN_LITERAL]);
const PARAMS: ParamEntry[] = [...ADMIN_PARAMS, ...NONADMIN_PARAMS];

export function dispatchApiPath(path: string, method: string, req: any, res: any): Promise<void> {
  return (async () => {
    const m = method.toUpperCase() as Method;
    let handler: Handler | undefined;
    let ctx: any;
    let known = false;

    const literal = LITERALS.get(path);
    if (literal) { known = true; handler = literal[m]; }
    else {
      for (const entry of PARAMS) {
        const mt = path.match(entry.pattern);
        if (mt) {
          known = true;
          ctx = { params: Promise.resolve(buildParams(entry.keys, mt)) };
          handler = entry.module[m];
          break;
        }
      }
    }

    if (!handler) {
      res.status(known ? 405 : 404).json({ error: known ? 'Method not allowed' : 'Not found' });
      return;
    }
    const nextReq = buildNextRequest(req);
    const response = await handler(nextReq, ctx);
    await sendNextResponse(res, response);
  })();
}
