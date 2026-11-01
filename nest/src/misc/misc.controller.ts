import { All, Controller, Req, Res } from '@nestjs/common';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import type { NextRequest } from 'next/server';
import { runHandler } from '../next-adapter';
import { appealFileHandler, appealsListHandler } from '@/features/support/appeals';
import { supportRequestHandler } from '@/features/support/requests';
import { supportThreadGetHandler, supportThreadReplyHandler, supportThreadCloseHandler } from '@/features/support/threads';
import { preferencesHandler } from '@/features/users/userHandlers';
import { dataUsageHandler } from '@/features/preferences/dataUsage';
import { feedbackHandler } from '@/features/feedback/feedbackHandlers';

/* Consolidated port of the remaining small public prefixes (support/*, preferences/*,
 * feedback) that were scattered across the legacy switch. Same bridge; one exact-path
 * table. admin/feedback and other inline cases stay on Next until their pass. */
const MISC_ROUTES: Array<[string, (request: NextRequest) => Promise<Response>]> = [
  ['support/tickets', appealFileHandler],
  ['support/tickets/create', appealFileHandler],
  ['support/appeal', appealFileHandler],
  ['support/tickets/appeals', appealsListHandler],
  ['support/request', supportRequestHandler],
  ['support/thread', supportThreadGetHandler],
  ['support/thread/reply', supportThreadReplyHandler],
  ['support/thread/close', supportThreadCloseHandler],
  ['preferences', preferencesHandler],
  ['preferences/data-usage', dataUsageHandler],
  ['feedback', feedbackHandler],
];

const HANDLERS = new Map(MISC_ROUTES);

@Controller('api')
export class MiscController {
  @All('support/*path')
  @All('preferences/*path')
  async dispatch(@Req() req: ExpressRequest, @Res() res: ExpressResponse): Promise<void> {
    const path = req.originalUrl.split('?')[0].replace(/^\/api\//, '');
    const handler = HANDLERS.get(path);
    if (!handler) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    await runHandler(handler, req, res);
  }

  @All('feedback')
  async feedback(@Req() req: ExpressRequest, @Res() res: ExpressResponse): Promise<void> {
    await runHandler(feedbackHandler, req, res);
  }

  // Bare /api/preferences has no trailing segment, so the wildcard can't match it.
  @All('preferences')
  async preferences(@Req() req: ExpressRequest, @Res() res: ExpressResponse): Promise<void> {
    await runHandler(preferencesHandler, req, res);
  }
}
