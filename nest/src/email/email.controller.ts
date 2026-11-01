import { All, Controller, Req, Res } from '@nestjs/common';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import type { NextRequest } from 'next/server';
import { runHandler } from '../next-adapter';
import { emailConfigHandler, emailTemplatesHandler, emailTestHandler } from '@/features/email/emailAdminHandlers';
import { getApiBaseUrl } from '@/config/app-urls';

/* Table-driven port of the legacy `email/*` dispatch (route.ts:896+). config/templates/
 * test reuse their existing handlers through the bridge. `email/unsubscribe` is a pure
 * 301 to the signed page (a mail client's image prefetch must never mutate state), so it
 * is reproduced directly rather than via a handler. Inline switch cases (admin/email-preview)
 * and standalone app/api/e/c|o/[id] tracking routes are ported in a later pass. */
const EMAIL_ROUTES: Array<[string, (request: NextRequest) => Promise<Response>]> = [
  ['email/config', emailConfigHandler],
  ['email/templates', emailTemplatesHandler],
  ['email/test', emailTestHandler],
];

const HANDLERS = new Map(EMAIL_ROUTES);

@Controller('api')
export class EmailController {
  @All('email/*path')
  async dispatch(@Req() req: ExpressRequest, @Res() res: ExpressResponse): Promise<void> {
    const path = req.originalUrl.split('?')[0].replace(/^\/api\//, '');

    if (path === 'email/unsubscribe') {
      const url = new URL(`${req.protocol}://${req.get('host') || 'localhost'}${req.originalUrl}`);
      const token = url.searchParams.get('token') || '';
      const target = `${getApiBaseUrl()}/api/emails/unsubscribe${token ? `?token=${encodeURIComponent(token)}` : ''}`;
      res.redirect(301, target);
      return;
    }

    const handler = HANDLERS.get(path);
    if (!handler) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    await runHandler(handler, req, res);
  }
}
