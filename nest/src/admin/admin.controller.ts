import { All, Controller, Req, Res } from '@nestjs/common';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { buildNextRequest, sendNextResponse } from '../next-adapter';
import { ADMIN_LITERAL, ADMIN_PARAMS, type Method } from './route-registry';

/* Mounts every existing admin route module under /api/admin/* without rewriting them:
 * each module exports GET/POST/... as (request, ctx) => Response, so we rebuild a real
 * NextRequest from Express and pipe the returned Response back. Literal paths resolve by
 * exact match; param paths ([id], [ref], [targetType]/[targetId]) resolve by regex and get
 * the `{ params }` object Next would pass. Unknown path or method -> 405/404 like Next. */
const LITERALS = new Map(ADMIN_LITERAL);

@Controller('api')
export class AdminController {
  @All('admin/*path')
  async dispatch(@Req() req: ExpressRequest, @Res() res: ExpressResponse): Promise<void> {
    const path = req.originalUrl.split('?')[0].replace(/^\/api\//, '');
    const method = req.method.toUpperCase() as Method;

    let handler: ((request: any, ctx?: any) => Promise<Response>) | undefined;
    let ctx: any;

    const literal = LITERALS.get(path);
    if (literal) {
      handler = literal[method];
    } else {
      for (const entry of ADMIN_PARAMS) {
        const m = path.match(entry.pattern);
        if (m) {
          const params: Record<string, unknown> = {};
          entry.keys.forEach((k, i) => {
            const raw = m[i + 1];
            if (typeof k === 'string') params[k] = decodeURIComponent(raw);
            else params[k.name] = raw ? raw.split('/').map(decodeURIComponent) : [];
          });
          // Next passes params as a Promise-like resolved inside the handler.
          ctx = { params: Promise.resolve(params) };
          handler = entry.module[method];
          break;
        }
      }
    }

    if (!handler) {
      res.status(LITERALS.has(path) || ADMIN_PARAMS.some((e) => path.match(e.pattern)) ? 405 : 404).json({ error: 'Method not allowed' });
      return;
    }

    const nextReq = buildNextRequest(req);
    const response = await handler(nextReq, ctx);
    await sendNextResponse(res, response);
  }
}
