import { All, Controller, Req, Res } from '@nestjs/common';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { runHandler } from '../next-adapter';
import { sessionHandler } from '@/features/auth/authHandlers';

/* Phase 1 first real port: session read. Reuses the existing handler verbatim so
 * cookie parsing, JWT verification, DB lookup and response shape are identical to
 * what Vercel serves today. Mounted at /api/auth/session (GET). */
@Controller('api/auth')
export class SessionController {
  @All('session')
  async session(@Req() req: ExpressRequest, @Res() res: ExpressResponse): Promise<void> {
    await runHandler(sessionHandler, req, res);
  }
}
