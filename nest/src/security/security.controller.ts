import { All, Controller, Req, Res } from '@nestjs/common';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import type { NextRequest } from 'next/server';
import { runHandler } from '../next-adapter';
import { changePasswordHandler, sessionsHandler, setPasswordHandler } from '@/features/users/userHandlers';
import { sessionRevokeByTokenHandler } from '@/features/auth/authHandlers';
import * as S from '@/features/security/securityHandlers';

/* Table-driven port of the legacy `security/*` dispatch (route.ts:734+). Most paths
 * are exact; two need special handling that mirrors the original switch:
 *  - security/phones: POST -> phonesAddHandler, else phonesRemoveHandler
 *  - security/sessions/[id]: DELETE a single session by id (param handler)
 * Handlers run unchanged through the Express<->NextRequest bridge. */
const SECURITY_ROUTES: Array<[string, (request: NextRequest) => Promise<Response>]> = [
  ['security/session-revoke', sessionRevokeByTokenHandler],
  ['security/password', changePasswordHandler],
  ['security/sessions', sessionsHandler],
  ['security/set-password', setPasswordHandler],
  ['security/events', S.securityEventsHandler],
  ['security/login-history', S.loginHistoryHandler],
  ['security/totp/setup', S.totpSetupHandler],
  ['security/totp/verify', S.totpVerifyHandler],
  ['security/totp/disable', S.totpDisableHandler],
  ['security/backup-codes/list', S.backupCodesListHandler],
  ['security/backup-codes/regenerate', S.backupCodesRegenerateHandler],
  ['security/recovery-email', S.recoveryEmailHandler],
  ['security/recovery-email/send-code', S.recoveryEmailSendCodeHandler],
  ['security/recovery-email/verify', S.recoveryEmailVerifyHandler],
  ['security/password-check', S.passwordCheckHandler],
  ['security/status', S.securityStatusHandler],
  ['security/sessions/revoke-all', S.sessionsRevokeAllHandler],
];

const HANDLERS = new Map(SECURITY_ROUTES);

@Controller('api')
export class SecurityController {
  @All('security/*path')
  async dispatch(@Req() req: ExpressRequest, @Res() res: ExpressResponse): Promise<void> {
    const path = req.originalUrl.split('?')[0].replace(/^\/api\//, '');
    const method = req.method.toUpperCase();

    // security/phones: add vs remove by HTTP verb.
    if (path === 'security/phones') {
      await runHandler(method === 'POST' ? S.phonesAddHandler : S.phonesRemoveHandler, req, res);
      return;
    }

    // security/sessions/[id]: revoke one session by trailing id.
    const m = path.match(/^security\/sessions\/([^/]+)$/);
    if (m && m[1] !== 'revoke-all') {
      const sessionId = decodeURIComponent(m[1]);
      await runHandler((request) => S.sessionRevokeHandler(request, sessionId), req, res);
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
