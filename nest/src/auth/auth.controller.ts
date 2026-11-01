import { All, Controller, Req, Res } from '@nestjs/common';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import type { NextRequest } from 'next/server';
import { runHandler } from '../next-adapter';
import * as A from '@/features/auth/authHandlers';

/* Table-driven port of the legacy catch-all's `auth/*` dispatch (route.ts:631+).
 * Each entry maps an API path to its existing handler; Nest mounts them via the
 * wildcard below and `runHandler` bridges Express<->NextRequest so the business
 * logic runs unchanged. Order is irrelevant because paths are exact (no params in
 * this group). Handlers take `(request)` even when unused — TS enforces arity, so
 * zero-arg ones (initLimits) are not included here. */
const AUTH_ROUTES: Array<[string, (request: NextRequest) => Promise<Response>]> = [
  ['auth/login', A.loginHandler],
  ['auth/signup', A.signupHandler],
  ['auth/email-exists', A.emailExistsHandler],
  ['auth/username-exists', A.usernameExistsHandler],
  ['auth/verify-email', A.verifySignupEmailHandler],
  ['auth/logout', A.logoutHandler],
  ['auth/email-otp/request', A.requestEmailOtpHandler],
  ['auth/email-otp/verify', A.verifyEmailOtpHandler],
  ['auth/signup-otp/request', A.requestSignupOtpHandler],
  ['auth/signup-otp/verify', A.signupOtpVerifyHandler],
  ['auth/change-email/request', A.changeEmailRequestHandler],
  ['auth/change-email/verify', A.changeEmailVerifyHandler],
  ['auth/oauth-consent', A.oauthConsentHandler],
  ['auth/oauth/consent', A.oauthConsentHandler],
  ['auth/oauth/pending', A.oauthPendingHandler],
  ['auth/oauth/complete', A.oauthSignupCompleteHandler],
  ['auth/oauth/attach', A.oauthAttachHandler],
  ['auth/login-otp/request', A.requestLoginOtpHandler],
  ['auth/login-otp/verify', A.verifyLoginOtpHandler],
  ['auth/magic-link/request', A.requestMagicLinkHandler],
  ['auth/google', A.googleAuthRedirectHandler],
  ['auth/google/callback', A.googleAuthCallbackHandler],
  ['auth/github', A.githubAuthRedirectHandler],
  ['auth/github/callback', A.githubAuthCallbackHandler],
  ['auth/discord', A.discordAuthRedirectHandler],
  ['auth/discord/callback', A.discordAuthCallbackHandler],
  ['auth/session', A.sessionHandler],
  ['auth/refresh', A.refreshHandler],
  ['auth/token', A.tokenHandler],
  ['auth/account-recovery', A.accountRecoveryHandler],
  ['auth/suspicious-login/confirm', A.suspiciousLoginConfirmHandler],
  ['auth/suspicious-login/deny', A.suspiciousLoginDenyHandler],
  ['auth/verify-2fa', A.verify2faLoginHandler],
  ['auth/recovery-2fa', A.recovery2faLoginHandler],
  ['auth/recovery-login/request', A.recoveryLoginRequestHandler],
  ['auth/recovery-login/verify', A.recoveryLoginVerifyHandler],
  ['auth/password-reset/request', A.requestPasswordResetHandler],
  ['auth/password-reset/verify', A.verifyPasswordResetHandler],
  ['auth/password-reset/confirm', A.confirmPasswordResetHandler],
  ['auth/password-reset/quick-login', A.quickLoginWithOtpHandler],
  ['auth/cli-token', A.cliTokenHandler],
  ['auth/verify', A.verifyHandler],
];

const HANDLERS = new Map(AUTH_ROUTES);

@Controller('api')
export class AuthController {
  @All('auth/*path')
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
