import { All, Controller, Req, Res } from '@nestjs/common';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import type { NextRequest } from 'next/server';
import { runHandler } from '../next-adapter';
import { profileHandler } from '@/features/auth/authHandlers';
import { welcomeBackHandler, welcomeBackAckHandler } from '@/features/status/welcomeBack';

/* Table-driven port of the legacy `users/*` dispatch (route.ts:649+). Profile read
 * plus welcome-back acknowledge; both reuse the existing handlers unchanged through
 * the Express<->NextRequest bridge. More users routes live in standalone app/api/user/*
 * files and are ported incrementally as their prefixes are retired from Next. */
const USER_ROUTES: Array<[string, (request: NextRequest) => Promise<Response>]> = [
  ['users/me', profileHandler],
  ['users/welcome-back', welcomeBackHandler],
  ['users/welcome-back/ack', welcomeBackAckHandler],
];

const HANDLERS = new Map(USER_ROUTES);

@Controller('api')
export class UsersController {
  @All('users/*path')
  async dispatch(@Req() req: ExpressRequest, @Res() res: ExpressResponse): Promise<void> {
    const path = req.originalUrl.split('?')[0].replace(/^\/api\//, '');
    const handler = HANDLERS.get(path);
    if (!handler) {
      res.status(404).json({ error: 'Not found' });
      return;
    }
    await runHandler(handler, req, res);
  }
}
