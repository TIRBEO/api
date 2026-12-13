import { NextResponse, NextRequest } from 'next/server';
import { prisma, isDbHealthy, dbErrorResponse } from '@/infrastructure/db/prisma';
import { getSession, holdsPermission, requireSession, isSessionUnavailable } from '@/features/auth/http-guards';
import { withRequestOrigin } from '@/infrastructure/observability/requestContext';
import { jsonError, jsonForbidden, jsonSessionUnavailable, addCorsToResponse } from '@/shared/response';
import { isPublicApiDoor } from '@/features/auth/publicDoors';
import { checkRateLimitWithInfo, ROUTE_LIMITS, type RateLimitResult } from '@/features/auth/rate-limit';
import { systemFaultRef } from '@/features/users/refcode';
import { clientIpOrUnknown } from '@/shared/client-ip';

import {
  loginHandler,
  signupHandler,
  emailExistsHandler,
  usernameExistsHandler,
  verifySignupEmailHandler,
  logoutHandler,
  profileHandler,
  requestEmailOtpHandler,
  verifyEmailOtpHandler,
  changeEmailRequestHandler,
  changeEmailVerifyHandler,
  googleAuthRedirectHandler,
  googleAuthCallbackHandler,
  githubAuthRedirectHandler,
  githubAuthCallbackHandler,
  discordAuthRedirectHandler,
  discordAuthCallbackHandler,
  verify2faLoginHandler,
  recovery2faLoginHandler,
  recoveryLoginRequestHandler,
  recoveryLoginVerifyHandler,
  requestSignupOtpHandler,
  signupOtpVerifyHandler,
  oauthConsentHandler,
  oauthPendingHandler,
  oauthSignupCompleteHandler,
  oauthAttachHandler,

  requestLoginOtpHandler,
  verifyLoginOtpHandler,
  requestMagicLinkHandler,
  requestPasswordResetHandler,
  verifyPasswordResetHandler,
  confirmPasswordResetHandler,
  quickLoginWithOtpHandler,
  accountRecoveryHandler,
  suspiciousLoginConfirmHandler,
  suspiciousLoginDenyHandler,
  verifyHandler,

   cliTokenHandler,
   sessionHandler,
   refreshHandler,
   tokenHandler,
   sessionRevokeByTokenHandler } from '@/features/auth/authHandlers';

// oauthHandlers removed — OAuth2 server models deleted

import {
  extendedProfileHandler,
  changePasswordHandler,
  sessionsHandler,
  notificationsHandler,
  oauthUnlinkHandler,
  integrationsHandler,
  mergeAccountsHandler,
  userActivityHandler,
  userRequestsHandler,
  userAppsHandler,
  userOverviewHandler,
  preferencesHandler,
  settingsHandler,
  consentHistoryHandler,
  setPasswordHandler,
  requestProfileEditOtpHandler,
  verifyProfileEditOtpHandler,
  avatarUploadHandler,
  notificationChannelsHandler,
  notificationCategoriesHandler,
  notificationSummaryHandler,
  notificationTipsHandler,
  exportDataHandler,
  deleteAccountRequestHandler,
  publicProfileHandler } from '@/features/users/userHandlers';

import { internalProfileHandler } from '@/features/users/internalProfileHandlers';

import { accountStatusHandler, adminAccountStatusHandler } from '@/features/status/accountStatus';
import { welcomeBackHandler, welcomeBackAckHandler } from '@/features/status/welcomeBack';
import { dataUsageHandler } from '@/features/preferences/dataUsage';
import { feedbackHandler, adminFeedbackHandler } from '@/features/feedback/feedbackHandlers';

import {
  emailConfigHandler,
  emailTemplatesHandler,
  emailTestHandler,
  adminEmailsHandler,
  adminEmailReplyHandler,
  adminEmailDetailHandler,
  behavioralEmailHandler,
  behavioralEmailTestHandler } from '@/features/email/emailAdminHandlers';


// helpHandlers removed — HelpArticle model deleted

// organizationHandlers removed (Organization feature not yet implemented)

import {
  securityEventsHandler,
  totpSetupHandler,
  totpVerifyHandler,
  totpDisableHandler,
  backupCodesRegenerateHandler,
  backupCodesListHandler,
  phonesAddHandler,
  phonesRemoveHandler,
  recoveryEmailHandler,
  recoveryEmailSendCodeHandler,
  recoveryEmailVerifyHandler,
  passwordCheckHandler,
  securityStatusHandler,
  sessionsRevokeAllHandler,
  sessionRevokeHandler } from '@/features/security/securityHandlers';

import {
  chatHandler } from '@/features/auth/authHandlers';

// oauthAdminHandlers removed — OAuth2 server models deleted

import {
  knownAccountsHandler,
  switchAccountHandler,
  removeKnownAccountHandler } from '@/features/auth/accountSwitchHandlers';

// connectedAccountsHandler removed (LinkedAccount model removed)

import { adminAnalyticsOverviewHandler } from '@/features/admin/adminAnalytics';
import { adminAnalyticsConsentedUsersHandler } from '@/features/admin/adminAnalyticsHandlers';

import {
  loginHistoryHandler } from '@/features/security/securityHandlers';



import {
  publicHealthHandler, detailedHealthHandler, poolHealthHandler } from '@/features/observability/health';
import {
  cacheDebugHandler, cacheResetDebugHandler,
  queryPerfDebugHandler, queryPerfResetDebugHandler,
  queryPerfConfigDebugHandler, queryPerfConfigUpdateDebugHandler } from '@/features/admin/debugHandlers';

// jobs module removed

import { getAccountsBaseUrl, getDashboardBaseUrl, getFormsBaseUrl, getSupportBaseUrl, getAdminBaseUrl, getCdnBaseUrl, getMyprofileBaseUrl, getApiBaseUrl, getAppDomain } from '@/config/app-urls';
import { accountChecksHandler } from '@/features/status/accountChecks';
import { appealFileHandler, appealsListHandler } from '@/features/support/appeals';
import { supportRequestHandler } from '@/features/support/requests';
import { supportThreadCloseHandler, supportThreadGetHandler, supportThreadReplyHandler } from '@/features/support/threads';
import { clampLimit, clampOffset } from '@/shared/limit';

const appUrl = (subdomain: string, path: string) => {
  const base = (() => {
    switch (subdomain) {
      case 'dashboard': return getDashboardBaseUrl();
      case 'admin': return getAdminBaseUrl();
      case 'forms': return getFormsBaseUrl();
      case 'support': return getSupportBaseUrl();
      case 'cdn': return getCdnBaseUrl();
      case 'accounts': return getAccountsBaseUrl();
      default: return getAccountsBaseUrl();
    }
  })();
  return `${base}${path}`;
};

/**
 * Origins this server may proxy to even though they resolve to a private
 * address.
 *
 * The blanket private-address ban further down is the right default — it is what
 * stops a server that proxies on request from being turned into a reader for the
 * cloud metadata endpoint. But it bans the platform's own apps too, which in
 * development are `localhost:3005` and on a LAN are `192.168.*`: precisely the
 * addresses a service-to-service profile call has to make.
 *
 * So the exception is a fixed list built from server configuration and never
 * from anything in the request, matched on the full origin (scheme + host +
 * port) rather than a hostname suffix, so a lookalike host cannot inherit the
 * trust by ending with the same name.
 */
function trustedInternalOrigins(): Set<string> {
  const bases = [
    getMyprofileBaseUrl(), getAccountsBaseUrl(), getDashboardBaseUrl(),
    getAdminBaseUrl(), getFormsBaseUrl(), getCdnBaseUrl(), getSupportBaseUrl(),
  ];
  const origins = new Set<string>();
  for (const base of bases) {
    try {
      const parsed = new URL(base);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') origins.add(parsed.origin);
    } catch {
      /* A malformed configured address narrows the list rather than widening
         it — the safe direction for a typo. */
    }
  }
  return origins;
}

const INTERNAL_ROUTES = [
  'auth/login', 'auth/signup', 'auth/email-exists', 'auth/username-exists', 'auth/logout',
  'auth/email-otp/request', 'auth/email-otp/verify',
    'auth/signup-otp/request', 'auth/signup-otp/verify',
    'auth/change-email/request', 'auth/change-email/verify',
  'auth/oauth-consent', 'auth/oauth/consent', 'auth/oauth/pending', 'auth/oauth/complete', 'auth/oauth/attach',
  'auth/login-otp/request', 'auth/login-otp/verify',
  'auth/magic-link/request', 'auth/magic-link/verify',
  'auth/google', 'auth/google/callback', 'auth/github', 'auth/github/callback',
  'auth/discord', 'auth/discord/callback',
  'auth/verify-2fa', 'auth/recovery-2fa',
  'auth/recovery-login/request', 'auth/recovery-login/verify',
  'auth/password-reset/request', 'auth/password-reset/verify', 'auth/password-reset/confirm', 'auth/password-reset/quick-login',
   'auth/account-recovery',
   'auth/suspicious-login/confirm', 'auth/suspicious-login/deny',
   'auth/session',
   'auth/refresh',
   'auth/token',
   'auth/accounts', 'auth/switch-account', 'auth/accounts/remove',
   'security/session-revoke',
   'auth/verify-email', 'auth/verify',
  'users/me',
  // Welcome-back card for a restored account (session-authed, read + ack).
  'users/welcome-back', 'users/welcome-back/ack',
  // 'internal/profile' is the profile service's own path to the account row. It
  // authenticates with a shared service token instead of a session, so the
  // per-request session lookup, role check and rate-limit bucket that a browser
  // call pays for are not paid again for the same profile four times over.
  'profile', 'internal/profile', 'security/password', 'security/sessions', 'security/set-password',
  'security/events', 'security/totp/setup', 'security/totp/verify', 'security/totp/disable',
  'security/backup-codes/list', 'security/backup-codes/regenerate', 'security/phones', 'security/recovery-email', 'security/recovery-email/send-code', 'security/recovery-email/verify',
  'security/password-check', 'security/sessions/revoke-all', 'security/login-history', 'security/status',
  'profile/request-edit-otp', 'profile/verify-edit-otp', 'profile/avatar', 'profile/check-username',
  'notifications', 'notifications/prefs', 'notifications/prefs/channels', 'notifications/prefs/categories', 'notifications/prefs/summary', 'notifications/prefs/tips', 'integrations', 'integrations/merge', 'user/activity', 'preferences', 'preferences/data-usage', 'settings', 'consent-history',
  'admin/heartbeat',
  'email/config', 'email/templates', 'email/test', 'email/unsubscribe',  'admin/emails', 'admin/emails/reply', 'admin/email-preview', 'admin/email/behavioral', 'admin/email/behavioral/test',
  'emails', 'emails/unsubscribe',
  'user/activity', 'user/requests', 'user/apps', 'user/overview', 'user/account-status', 'user/account-checks',
  'admin/account-status',
  'admin/security/score',
  'admin/analytics/overview', 'admin/analytics/consented-users', 'admin/maintenance',
  // connected-accounts removed — OAuth IDs stored on users table directly
  'user/export-data', 'user/delete-account', 'profile/public',
  'content/health',
    'auth/cli-token',
   'feedback',
   'chat',
   'admin/feedback',    'health',
    'health/pool',
    'debug/cache',
    'debug/cache/reset',
    'debug/query-perf',
    'debug/query-perf/reset',
    'debug/query-perf/config',
    'debug/rate-limits/reset',
  // Support
  'support/tickets', 'support/tickets/create',  'support/tickets/appeals', 'support/appeal',
  'support/request', 'support/thread', 'support/thread/reply', 'support/thread/close',


];

// IP-level blocking is delegated to Cloudflare (WAF / rate rules) — the API
// never rejects on IP. What closes an account, which doors a closed account
// keeps, and the body that says so all live in features/auth/blockFacts, and
// the edge asks them of every request. This asks the same question again here,
// for the callers the edge had no session to look up — an API key.
async function closedAccountRefusal(userId: string | undefined, pathStr: string, method: string) {
  if (!userId || isPublicApiDoor(`/api/${pathStr}`, method)) return null;
  try {
    const { closedAccountGate } = await import('@/features/auth/blockFacts');
    return await closedAccountGate(userId, `/api/${pathStr}`, method);
  } catch (e: any) {
    console.error('[BLOCKLIST] closure check failed:', e?.message);
    return null;
  }
}

interface RouteMatch {
  path: string;
  method: string;
  internal: boolean;
  allowedRoles: string[];
  meta?: Record<string, string | undefined>;
  /** Optional absolute proxy target; derived from path when absent. */
  target?: string;
}

function matchRoute(slug: string[], method: string): RouteMatch | undefined {
  const pathPart = slug.join('/');

  // Handle email/templates/{name} dynamic route
  // Handle admin/emails/{id} dynamic route
  if (slug.length === 3 && slug[0] === 'admin' && slug[1] === 'emails') {
    const emailId = slug[2];
    if (method.toUpperCase() === 'GET') {
      return { path: 'admin/emails/[id]', method: 'GET', internal: true, allowedRoles: ['guest'], meta: { emailId } };
    }
  }

  // Handle security/sessions/{id} dynamic route
  if (slug.length === 3 && slug[0] === 'security' && slug[1] === 'sessions' && slug[2] !== 'revoke-all') {
    const sessionId = slug[2];
    if (method.toUpperCase() === 'DELETE') {
      return { path: 'security/sessions/[id]', method, internal: true, allowedRoles: ['guest'], meta: { sessionId } };
    }
  }


// connected-accounts routes removed (LinkedAccount model removed)

  // Handle profile/oauth/{provider} dynamic route (unlink OAuth account)
  if (slug.length === 3 && slug[0] === 'profile' && slug[1] === 'oauth') {
    if (method.toUpperCase() === 'DELETE') {
      return { path: 'profile/oauth/[provider]', method, internal: true, allowedRoles: ['guest'], meta: { provider: slug[2] } };
    }
  }

  if (INTERNAL_ROUTES.includes(pathPart)) {
    const methodMap: Record<string, string[]> = {
      'auth/login': ['POST'],
      'auth/signup': ['POST'],
      'auth/email-exists': ['POST'],
      'auth/username-exists': ['POST'],
      'profile/check-username': ['GET'],
      'auth/verify-email': ['POST'],
      'auth/verify': ['GET'],
      'auth/logout': ['POST'],
      'auth/email-otp/request': ['POST'],
      'auth/email-otp/verify': ['POST'],
       'auth/signup-otp/request': ['POST'],
       'auth/signup-otp/verify': ['POST'],
       'auth/change-email/request': ['POST'],
       'auth/change-email/verify': ['POST'],
      'auth/oauth-consent': ['POST'],
      'auth/oauth/consent': ['POST'],
      'auth/oauth/pending': ['GET'],
      'auth/oauth/complete': ['POST'],
      'auth/oauth/attach': ['POST'],
      'auth/login-otp/request': ['POST'],
      'auth/login-otp/verify': ['POST'],
      'auth/magic-link/request': ['POST'],
      'auth/magic-link/verify': ['GET', 'POST'],
      'auth/google': ['GET'],
      'auth/google/callback': ['GET'],
      'auth/github': ['GET'],
      'auth/github/callback': ['GET'],
      'auth/discord': ['GET'],
      'auth/discord/callback': ['GET'],
      'auth/verify-2fa': ['POST'],
      'auth/recovery-2fa': ['POST'],
      'auth/recovery-login/request': ['POST'],
      'auth/recovery-login/verify': ['POST'],
      'auth/password-reset/request': ['POST'],
      'auth/password-reset/verify': ['POST'],
      'auth/password-reset/confirm': ['POST'],
      'auth/password-reset/quick-login': ['POST'],
       'auth/account-recovery': ['POST'],
       'auth/suspicious-login/confirm': ['POST'],
       'auth/suspicious-login/deny': ['POST'],
       'auth/session': ['GET'],
       'auth/refresh': ['POST'],
       'auth/token': ['GET'],
       'auth/accounts': ['GET'],
       'auth/switch-account': ['POST'],
       'auth/accounts/remove': ['POST'],
        'security/session-revoke': ['POST'],
       'users/me': ['GET', 'PATCH'],
      'users/welcome-back': ['GET'],
      'users/welcome-back/ack': ['POST'],
      'profile': ['GET', 'PATCH', 'PUT'],
      'internal/profile': ['GET', 'PATCH'],
      'security/password': ['POST'],
      'security/sessions': ['GET', 'DELETE'],
      'security/set-password': ['POST'],
      'security/events': ['GET'],
      'security/totp/setup': ['POST'],
      'security/totp/verify': ['POST'],
      'security/totp/disable': ['DELETE'],
      'security/backup-codes/list': ['GET'],
      'security/backup-codes/regenerate': ['POST'],
      'security/phones': ['POST', 'DELETE'],
      'security/recovery-email': ['PUT'],
      'security/recovery-email/send-code': ['POST'],
      'security/recovery-email/verify': ['POST'],
      'security/login-history': ['GET'],
      'security/password-check': ['POST'],
      'security/status': ['GET'],
      'security/sessions/revoke-all': ['DELETE'],
      'profile/request-edit-otp': ['POST'],
      'profile/verify-edit-otp': ['POST'],
      'profile/avatar': ['POST'],
      'notifications': ['GET', 'PATCH', 'DELETE'],
      'notifications/prefs': ['GET', 'PUT'],
      'notifications/prefs/channels': ['GET', 'PUT'],
      'notifications/prefs/categories': ['GET', 'PUT'],
      'notifications/prefs/summary': ['GET', 'PUT'],
      'notifications/prefs/tips': ['GET', 'PUT'],
      'integrations': ['GET', 'POST', 'DELETE'],
      'integrations/merge': ['POST'],

      'user/activity': ['GET'],
      'user/requests': ['GET'],
      'preferences': ['GET', 'PATCH'],
      'preferences/data-usage': ['GET', 'PUT', 'PATCH'],
      'settings': ['GET', 'PATCH'],
      'consent-history': ['GET'],
      'admin/heartbeat': ['POST'],
      'email/config': ['GET', 'PATCH'],
      'email/templates': ['GET', 'POST'],
      'email/test': ['POST'],
      'email/unsubscribe': ['GET', 'POST'],
      'admin/emails': ['GET'],
      'admin/emails/reply': ['POST'],
      'admin/email-preview': ['GET'],
      'admin/email/behavioral': ['GET', 'PATCH', 'POST'],
      'admin/email/behavioral/test': ['POST'],
      'emails': ['GET'],
      'emails/unsubscribe': ['GET', 'POST'],
      'user/apps': ['GET', 'POST', 'PUT', 'DELETE'],
      'user/overview': ['GET'],
      'user/account-status': ['GET'],
      'user/account-checks': ['GET'],
      'admin/account-status': ['PUT'],
      'admin/security/score': ['GET'],
      'admin/maintenance': ['GET', 'POST'],
      'admin/analytics/overview': ['GET'],
      'admin/analytics/consented-users': ['GET'],
      // connected-accounts removed — OAuth IDs stored on users table directly
      'user/export-data': ['GET', 'POST'],
      'user/delete-account': ['GET', 'POST', 'DELETE'],
      'profile/public': ['GET'],       'auth/cli-token': ['POST'],
      'feedback': ['POST', 'GET'],
      'chat': ['POST'],
      'admin/feedback': ['GET'],
      'health': ['GET'],
      'health/pool': ['GET'],
      'debug/cache': ['GET'],
      'debug/cache/reset': ['POST'],
      'debug/query-perf': ['GET'],
      'debug/query-perf/reset': ['POST'],
      'debug/query-perf/config': ['GET', 'PUT'],
      'debug/rate-limits/reset': ['POST'],
      // Content

      'content/health': ['GET'],
      // Support
      'support/tickets': ['GET', 'POST'],
      'support/tickets/create': ['POST'],
      'support/appeal': ['POST'],
      'support/tickets/appeals': ['GET'],
      'support/request': ['POST'],
      'support/thread': ['GET'],
      'support/thread/reply': ['POST'],
      'support/thread/close': ['POST'] };
    const allowed = methodMap[pathPart];
    if (allowed && allowed.includes(method.toUpperCase())) {
      return { path: pathPart, method, internal: true, allowedRoles: ['guest'] };
    }
  }
  return undefined;
}

export async function GET(request: NextRequest, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug = [] } = await params;
  return handler(request, slug, 'GET');
}
export async function POST(request: NextRequest, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug = [] } = await params;
  return handler(request, slug, 'POST');
}
export async function PUT(request: NextRequest, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug = [] } = await params;
  return handler(request, slug, 'PUT');
}
export async function DELETE(request: NextRequest, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug = [] } = await params;
  return handler(request, slug, 'DELETE');
}
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug = [] } = await params;
  return handler(request, slug, 'PATCH');
}

/**
 * Every API route in one door, which is why the request's origin is put on the
 * async chain here: a change written three calls deep can say which machine and
 * which place it came from without fifty handlers threading `request` down to
 * the writer. See infrastructure/observability/requestContext.
 */
async function handler(request: NextRequest, slug: string[], method: string) {
  return withRequestOrigin(request.headers, () => dispatch(request, slug, method));
}

async function dispatch(request: NextRequest, slug: string[], method: string) {
  const ip = clientIpOrUnknown(request.headers);
  const authHeader = request.headers.get('authorization') || '';
  const pathStr = slug.join('/');
  let session: any = null;
  /** True when a session was offered but could not be looked up. Distinct from
      "no session": answering 401 here is what signs people out of a live
      account, because every client treats a 401 as a dead credential. */
  let sessionUnusable = false;

  try {
    session = await getSession(request);
    if (!session && authHeader) {
      // Only actual API keys (tb_…) can resolve via the API-key path. A Bearer
      // JWT (eyJ…) is handled by cookie/session auth above — do NOT log it as an
      // API-key failure, or every dashboard request spams 401-noise even on 200s.
      const bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim();
      if (bearerToken.startsWith('tb_')) {
        console.warn(`[AUTH] API key auth FAILED — header present but no valid key found, path: ${pathStr}, method: ${method}`);
      }
    }
  } catch (e: any) {
    if (isSessionUnavailable(e)) {
      sessionUnusable = true;
      console.error(`[HANDLER] session lookup unavailable — path: ${pathStr}`);
    } else {
      console.error('[HANDLER] getSession failed:', e?.message);
    }
  }

  /* The lookup never answered. Every handler below reads `session === null`
     and answers 401, and 401 is the one status the clients obey by discarding a
     session that is still alive — so the API refuses on its own behalf here,
     with a status that means "ask again in a moment". `auth/*` and `health`
     stay reachable: signing in, refreshing and signing out must not depend on a
     lookup that this request could not make. */
  if (sessionUnusable && !pathStr.startsWith('auth/') && pathStr !== 'health') {
    return jsonSessionUnavailable(request);
  }

  // ── Vercel serverless: trigger due background jobs on first request ──
  // Fire-and-forget — does not block the response, and gated per instance so a
  // busy request stream does not turn a daily job check into a pool contest.
  if (process.env.VERCEL && !pathStr.startsWith('cron') && !pathStr.startsWith('queue')) {
    import('@/jobs/job-gate').then(({ runDueJobsFromRequest }) => {
      runDueJobsFromRequest().catch(() => {});
    }).catch(() => {});
  }

  const refusal = await closedAccountRefusal(session?.userId, pathStr, method);
  if (refusal) {
    console.warn(`[AUTH] Closed account at a door it does not keep — ip: ${ip}, user: ${session?.userId}, path: ${pathStr}`);
    return addCorsToResponse(NextResponse.json(refusal, { status: 403 }), request);
  }

  // Redirect user-facing paths to the dashboard instead of returning 404.
  // The API server only serves /api/* routes; pages live on myprofile.tirbeo.com.
  // Skip paths that are registered internal API routes (e.g. support/tickets).
  if (!pathStr || pathStr.startsWith('account') || pathStr.startsWith('settings') || pathStr.startsWith('overview') || pathStr.startsWith('support')) {
    const isInternal = INTERNAL_ROUTES.some((r) => pathStr === r || pathStr.startsWith(r + '/'));
    if (!isInternal) {
      const appDomain = getAppDomain();
      const dashboardBase = `https://myprofile.${appDomain}`;
      if (!pathStr) {
        return NextResponse.json({
          service: 'Tirbeo API',
          status: 'healthy',
          docs: '/api/health',
          dashboard: dashboardBase,
          accounts: `https://accounts.${appDomain}` });
      }
      const target = `${dashboardBase}/${pathStr}`;
      /* Only a navigation gets sent to the dashboard. A 307 keeps the method on
         the follow-up, so a write to an unconfigured path (a support request,
         say) came back as a 405 from a settings *page* — a status that describes
         the page rather than the missing route, and a body nobody can read. */
      if (method.toUpperCase() !== 'GET') {
        return jsonError(`Route not configured: ${method} ${pathStr}`, 404);
      }
      return NextResponse.redirect(target);
    }
  }

  const route = matchRoute(slug, method);
  if (!route) {
    console.warn(`[ROUTE] Not found — path: ${pathStr}, method: ${method}`);
    return jsonError(`Route not configured: ${method} ${pathStr}`, 404);
  }

  let rateLimitInfo: RateLimitResult | null = null;
  const routeLimit = ROUTE_LIMITS[pathStr] ?? (route.path ? ROUTE_LIMITS[route.path] : undefined);
  const isAuth = pathStr.startsWith('auth/');
  rateLimitInfo = await checkRateLimitWithInfo(`${pathStr}:${ip}`, isAuth, routeLimit);
  if (!rateLimitInfo.allowed) {
    console.warn(`[RATE LIMIT] Exceeded — path: ${pathStr}, ip: ${ip}`);
    return NextResponse.json({ error: 'Too many requests. Please slow down.' }, { status: 429, headers: { 'Retry-After': String(rateLimitInfo.reset), 'X-RateLimit-Limit': String(rateLimitInfo.limit), 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(rateLimitInfo.reset) } });
  }

  // Helper to add rate limit headers to a response
  function addRateLimitHeaders(response: NextResponse): NextResponse {
    if (rateLimitInfo) {
      response.headers.set('X-RateLimit-Limit', String(rateLimitInfo.limit));
      response.headers.set('X-RateLimit-Remaining', String(rateLimitInfo.remaining));
      response.headers.set('X-RateLimit-Reset', String(rateLimitInfo.reset));
    }
    return response;
  }

  // ── DB Health Check ──
  // Quick cached check — if DB is confirmed down, return 503 immediately
  // without waiting for the query to timeout. Health and auth routes bypass
  // this check since they handle their own DB errors gracefully.
  const SKIP_DB_CHECK = [
    'health', 'health/pool',
    'public/app-config', 'public/help-config', 'public/faq', 'public/theme',
    'public/branding', 'public/landing', 'public/landing-config', 'admin/check-setup',
    'auth/google', 'auth/google/callback', 'auth/github', 'auth/github/callback',
    'auth/discord', 'auth/discord/callback', 'auth/refresh', 'auth/session',
  ];
  if (!SKIP_DB_CHECK.includes(pathStr)) {
    const dbOk = await isDbHealthy();
    if (!dbOk) {
      console.warn(`[DB-HEALTH] Rejecting request — DB is down: ${method} ${pathStr}`);
      return dbErrorResponse() as any;
    }
  }

  if (route.internal) {
    let resp: NextResponse;
    try {
      switch (route.path) {
      case 'auth/login':
        resp = await loginHandler(request);
        break;
      case 'auth/signup':
        resp = await signupHandler(request);
        break;
      case 'auth/email-exists':
        resp = await emailExistsHandler(request);
        break;
      case 'auth/username-exists':
        resp = await usernameExistsHandler(request);
        break;
      case 'auth/verify-email':
        resp = await verifySignupEmailHandler(request);
        break;
      case 'auth/logout':
        resp = await logoutHandler(request);
        break;
      case 'users/me':
        resp = await profileHandler(request);
        break;
      case 'users/welcome-back':
        resp = await welcomeBackHandler(request);
        break;
      case 'users/welcome-back/ack':
        resp = await welcomeBackAckHandler(request);
        break;
      case 'auth/email-otp/request':
        resp = await requestEmailOtpHandler(request);
        break;
      case 'auth/email-otp/verify':
        resp = await verifyEmailOtpHandler(request);
        break;
      case 'auth/signup-otp/request':
        resp = await requestSignupOtpHandler(request);
        break;
      case 'auth/signup-otp/verify':
        resp = await signupOtpVerifyHandler(request);
        break;
      case 'auth/change-email/request':
        resp = await changeEmailRequestHandler(request);
        break;
      case 'auth/change-email/verify':
        resp = await changeEmailVerifyHandler(request);
        break;
      case 'auth/oauth-consent':
      case 'auth/oauth/consent':
        resp = await oauthConsentHandler(request);
        break;
      case 'auth/oauth/pending':
        resp = await oauthPendingHandler(request);
        break;
      case 'auth/oauth/complete':
        resp = await oauthSignupCompleteHandler(request);
        break;
      case 'auth/oauth/attach':
        resp = await oauthAttachHandler(request);
        break;
      case 'auth/login-otp/request':
        resp = await requestLoginOtpHandler(request);
        break;
      case 'auth/login-otp/verify':
        resp = await verifyLoginOtpHandler(request);
        break;
      case 'auth/magic-link/request':
        resp = await requestMagicLinkHandler(request);
        break;
      case 'auth/google':
        resp = await googleAuthRedirectHandler(request);
        break;
      case 'auth/google/callback':
        resp = await googleAuthCallbackHandler(request);
        break;
      case 'auth/github':
        resp = await githubAuthRedirectHandler(request);
        break;
      case 'auth/github/callback':
        resp = await githubAuthCallbackHandler(request);
        break;
      case 'auth/discord':
        resp = await discordAuthRedirectHandler(request);
        break;
      case 'auth/discord/callback':
        resp = await discordAuthCallbackHandler(request);
        break;
      case 'auth/session':
        resp = await sessionHandler(request);
        break;
      case 'auth/refresh':
        resp = await refreshHandler(request);
        break;
      case 'auth/token':
        resp = await tokenHandler(request);
        break;
      case 'auth/accounts':
        resp = await knownAccountsHandler(request);
        break;
      case 'auth/switch-account':
        resp = await switchAccountHandler(request);
        break;
      case 'auth/accounts/remove':
        resp = await removeKnownAccountHandler(request);
        break;
      case 'security/session-revoke':
        resp = await sessionRevokeByTokenHandler(request);
        break;
      case 'auth/account-recovery':
        resp = await accountRecoveryHandler(request);
        break;
      case 'auth/suspicious-login/confirm':
        resp = await suspiciousLoginConfirmHandler(request);
        break;
      case 'auth/suspicious-login/deny':
        resp = await suspiciousLoginDenyHandler(request);
        break;
      case 'auth/verify-2fa':
        resp = await verify2faLoginHandler(request);
        break;
      case 'auth/recovery-2fa':
        resp = await recovery2faLoginHandler(request);
        break;
      case 'auth/recovery-login/request':
        resp = await recoveryLoginRequestHandler(request);
        break;
      case 'auth/recovery-login/verify':
        resp = await recoveryLoginVerifyHandler(request);
        break;
      case 'auth/password-reset/request':
        resp = await requestPasswordResetHandler(request);
        break;
      case 'auth/password-reset/verify':
        resp = await verifyPasswordResetHandler(request);
        break;
      case 'auth/password-reset/confirm':
        resp = await confirmPasswordResetHandler(request);
        break;
      case 'auth/password-reset/quick-login':
        resp = await quickLoginWithOtpHandler(request);
        break;
      case 'profile':
        resp = await extendedProfileHandler(request);
        break;
      case 'internal/profile':
        resp = await internalProfileHandler(request);
        break;
      case 'security/password':
        resp = await changePasswordHandler(request);
        break;
      case 'security/sessions':
        resp = await sessionsHandler(request);
        break;
      case 'security/set-password':
        resp = await setPasswordHandler(request);
        break;
      case 'security/events':
        resp = await securityEventsHandler(request);
        break;
      case 'security/login-history':
        resp = await loginHistoryHandler(request);
        break;
      case 'security/totp/setup':
        resp = await totpSetupHandler(request);
        break;
      case 'security/totp/verify':
        resp = await totpVerifyHandler(request);
        break;
      case 'security/totp/disable':
        resp = await totpDisableHandler(request);
        break;
      case 'security/backup-codes/list':
        resp = await backupCodesListHandler(request);
        break;
      case 'security/backup-codes/regenerate':
        resp = await backupCodesRegenerateHandler(request);
        break;
      case 'security/phones':
        resp = (method.toUpperCase() === 'POST') ? await phonesAddHandler(request) : await phonesRemoveHandler(request);
        break;
      case 'security/recovery-email':
        resp = await recoveryEmailHandler(request);
        break;
      case 'security/recovery-email/send-code':
        resp = await recoveryEmailSendCodeHandler(request);
        break;
      case 'security/recovery-email/verify':
        resp = await recoveryEmailVerifyHandler(request);
        break;
      case 'security/password-check':
        resp = await passwordCheckHandler(request);
        break;
      case 'security/status':
        resp = await securityStatusHandler(request);
        break;
      case 'security/sessions/revoke-all':
        resp = await sessionsRevokeAllHandler(request);
        break;
      case 'security/sessions/[id]':
        resp = await sessionRevokeHandler(request, (route as any).meta.sessionId);
        break;
      case 'profile/request-edit-otp':
        resp = await requestProfileEditOtpHandler(request);
        break;
      case 'profile/verify-edit-otp':
        resp = await verifyProfileEditOtpHandler(request);
        break;
      case 'profile/avatar':
        resp = await avatarUploadHandler(request);
        break;
      case 'profile/check-username':
        resp = await usernameExistsHandler(request);
        break;
      case 'profile/oauth/[provider]':
        resp = await oauthUnlinkHandler(request, (route as any).meta.provider);
        break;
      case 'notifications':
        resp = await notificationsHandler(request);
        break;
      // notifications/prefs handled by standalone route at app/api/notifications/prefs/
      case 'notifications/prefs/channels':
        resp = await notificationChannelsHandler(request);
        break;
      case 'notifications/prefs/categories':
        resp = await notificationCategoriesHandler(request);
        break;
      case 'notifications/prefs/summary':
        resp = await notificationSummaryHandler(request);
        break;
      case 'notifications/prefs/tips':
        resp = await notificationTipsHandler(request);
        break;
      // notifications/push routes handled by standalone routes at app/api/notifications/push/
      case 'integrations':
        resp = await integrationsHandler(request);
        break;
      case 'integrations/merge':
        resp = await mergeAccountsHandler(request);
        break;
      case 'user/requests':
        resp = await userRequestsHandler(request);
        break;
      case 'user/activity':
        resp = await userActivityHandler(request);
        break;
      case 'preferences':
        resp = await preferencesHandler(request);
        break;
      case 'preferences/data-usage':
        resp = await dataUsageHandler(request);
        break;
      case 'user/account-status':
        resp = await accountStatusHandler(request);
        break;
      case 'user/account-checks':
        resp = await accountChecksHandler(request);
        break;
      case 'admin/account-status':
        resp = await adminAccountStatusHandler(request);
        break;
      case 'settings':
        resp = await settingsHandler(request);
        break;
      case 'consent-history':
        resp = await consentHistoryHandler(request);
        break;
      // admin/heartbeat handled by standalone route at app/api/admin/heartbeat/
      case 'email/config':
        resp = await emailConfigHandler(request);
        break;
      case 'email/templates':
        resp = await emailTemplatesHandler(request);
        break;
      case 'email/test':
        resp = await emailTestHandler(request);
        break;
      case 'email/unsubscribe': {
        /* Legacy path kept for links already sitting in inboxes, but it no
           longer mutates on GET — a mail client's image prefetch must never
           be able to unsubscribe someone. Everything funnels to the signed
           page, which requires an explicit POST to change anything. */
        const url = new URL(request.url);
        const token = url.searchParams.get('token') || '';
        const apiBase = getApiBaseUrl();
        resp = NextResponse.redirect(`${apiBase}/api/emails/unsubscribe${token ? `?token=${encodeURIComponent(token)}` : ''}`, 301);
        break;
      }
      case 'admin/emails':
        resp = await adminEmailsHandler(request);
        break;
      case 'admin/email/behavioral':
        resp = await behavioralEmailHandler(request);
        break;
      case 'admin/email/behavioral/test':
        resp = await behavioralEmailTestHandler(request);
        break;

      case 'admin/emails/reply':
        resp = await adminEmailReplyHandler(request);
        break;
      case 'admin/email-preview': {
        const adminSess = await requireSession(request);
        if (adminSess instanceof NextResponse) { resp = adminSess; break; }
        const admUser = await prisma.user.findUnique({ where: { id: adminSess.userId }, select: { isAdmin: true } });
        if (!admUser?.isAdmin) { resp = jsonForbidden('Admin only'); break; }
        const epUrl = new URL(request.url);
        const epTemplate = epUrl.searchParams.get('template') || 'welcome';
        // Preview what a send would actually deliver: the admin-edited row if
        // one exists, the code template otherwise — same precedence as
        // `sendTemplateEmail`. Previewing only the built-in would show an admin
        // a mail they are no longer sending.
        const override = await prisma.emailTemplate
          .findUnique({ where: { slug: epTemplate.trim().toLowerCase() } })
          .catch(() => null);
        const { getTemplate } = await import('@/features/email/email-templates');
        const { getBranding } = await import('@/features/branding/branding');
        const branding = await getBranding();
        const tmpl = override || getTemplate(epTemplate, branding.logoUrl);
        if (tmpl) {
          const { renderTemplate } = await import('@/features/email/email');
          // One shared manifest — see features/email/sample-vars.ts. This
          // block used to carry its own 44-name list that had drifted out of
          // sync with the catalogue, so most previews rendered the raw
          // `{{token}}` to the admin instead of a value.
          const { previewVars } = await import(
            '@/features/email/sample-vars'
          );
          const sampleVars = previewVars(epTemplate, {
            accountsUrl: getAccountsBaseUrl(),
            dashboardUrl: getDashboardBaseUrl() });
          const html = renderTemplate(tmpl.html, sampleVars);
          resp = NextResponse.json({ html });
        } else {
          resp = NextResponse.json({ error: `Template '${epTemplate}' not found` }, { status: 404 });
        }
        break;
      }
      case 'emails': {
        const emSession = await requireSession(request);
        if (emSession instanceof NextResponse) { resp = emSession; break; }
        const { prisma: emPrisma } = await import('@/infrastructure/db/prisma');
        const emUrl = new URL(request.url);
        const emLimit = clampLimit(emUrl.searchParams.get('limit'), { fallback: 50, max: 200 });
        const emOffset = clampOffset(emUrl.searchParams.get('offset'));
        // The whole queue only for a role that holds `email.read` — `isAdmin`
        // says somebody is staff, not which kind. Everyone else sees their own
        // jobs (userId covers all of a user's addresses).
        const emSeesAll = await holdsPermission(request, 'email.read');
        const emWhere: any = emSeesAll ? {} : { userId: emSession.userId };
        const [emItems, emTotal] = await Promise.all([
          emPrisma.email_jobs.findMany({ where: emWhere, orderBy: { createdAt: 'desc' }, take: emLimit, skip: emOffset }),
          emPrisma.email_jobs.count({ where: emWhere }),
        ]);
        resp = NextResponse.json({ items: emItems, total: emTotal, limit: emLimit, offset: emOffset });
        break;
      }
      case 'emails/unsubscribe': {
        /* Tamper-resistance is structural: the address and the category come
           from the SIGNED token (a server lookup), never from a form field or
           the query string. The page renders no editable input, so there is
           nothing for a visitor to change. RFC 8058 one-click POSTs carry only
           the token too, which is exactly what this flow needs. */
        const euUrl = new URL(request.url);
        const euToken = euUrl.searchParams.get('token') || '';
        try {
          const { verifyUnsubscribeToken, processUnsubscribe } = await import('@/features/email/emailPrefs');
          const { renderUnsubscribePage } = await import('@/features/email/unsubscribe-page');
          const euPage = (html: string, status = 200) =>
            new NextResponse(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex' } });

          const decoded = euToken ? verifyUnsubscribeToken(euToken) : null;
          if (!decoded) {
            resp = euPage(renderUnsubscribePage({
              kind: 'notice',
              message: euToken
                ? 'This unsubscribe link is invalid or has expired. Please use the link from a recent email.'
                : 'Use the unsubscribe link that was sent to your inbox — unsubscribing requires proof that you own the address.',
            }), 400);
            break;
          }

          // The token's owner + their primary confirmed address: derived, not supplied.
          const euOwner = await prisma.userEmail.findFirst({
            where: { userId: decoded.userId },
            orderBy: [{ isPrimary: 'desc' }, { createdAt: 'asc' }],
            select: { address: true },
          });
          if (!euOwner) {
            resp = euPage(renderUnsubscribePage({ kind: 'notice', message: 'No email address is attached to this account anymore, so there is nothing to unsubscribe.' }), 404);
            break;
          }

          if (request.method === 'POST') {
            // Double-submit CSRF only when the browser can provide one; mail
            // clients' one-click POSTs carry cookies but no JS, hence the
            // cookie-vs-header fallback below.
            await processUnsubscribe(decoded.userId, decoded.category);
            console.log(`[EMAIL/UNSUBSCRIBE] ${decoded.category} unsubscribed via signed token (user ${decoded.userId})`);
            resp = NextResponse.redirect(`${euUrl.origin}/api/emails/unsubscribe?token=${encodeURIComponent(euToken)}&success=1`, 303);
            break;
          }

          resp = euPage(euUrl.searchParams.get('success') === '1'
            ? renderUnsubscribePage({ kind: 'done', category: decoded.category })
            : renderUnsubscribePage({ kind: 'confirm', token: euToken, address: euOwner.address, category: decoded.category }));
        } catch (err: any) {
          console.error('[EMAIL/UNSUBSCRIBE] Error:', err?.message);
          const { renderUnsubscribePage } = await import('@/features/email/unsubscribe-page');
          resp = new NextResponse(renderUnsubscribePage({ kind: 'notice', message: 'Something went wrong. Please try the link again.' }), { status: 500, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
        break;
      }
      case 'admin/analytics/overview':
        resp = await adminAnalyticsOverviewHandler(request);
        break;
      case 'admin/analytics/consented-users':
        resp = await adminAnalyticsConsentedUsersHandler(request);
        break;

      // admin/maintenance handled by standalone route at app/api/admin/maintenance/

// connected-accounts routes removed (LinkedAccount model removed)
      case 'user/export-data':
        resp = await exportDataHandler(request);
        break;
      case 'user/delete-account':
        resp = await deleteAccountRequestHandler(request);
        break;
      case 'profile/public':
        resp = await publicProfileHandler(request);
        break;
      case 'auth/cli-token':
        resp = await cliTokenHandler(request);
        break;

      case 'chat':
        resp = await chatHandler(request);
        break;

      case 'feedback':
        resp = await feedbackHandler(request);
        break;
      case 'admin/feedback':
        resp = await adminFeedbackHandler(request);
        break;
      case 'user/apps':
        resp = await userAppsHandler(request);
        break;
      case 'user/overview':
        resp = await userOverviewHandler(request);
        break;
      case 'auth/verify':
        resp = await verifyHandler(request);
        break;

      case 'admin/emails/[id]':
        resp = await adminEmailDetailHandler(request, (route as any).meta.emailId);
        break;
      case 'support/tickets':
      case 'support/tickets/create':
      case 'support/appeal':
        resp = await appealFileHandler(request);
        break;
      case 'support/tickets/appeals':
        resp = await appealsListHandler(request);
        break;
      case 'support/request':
        resp = await supportRequestHandler(request);
        break;
      case 'support/thread':
        resp = await supportThreadGetHandler(request);
        break;
      case 'support/thread/reply':
        resp = await supportThreadReplyHandler(request);
        break;
      case 'support/thread/close':
        resp = await supportThreadCloseHandler(request);
        break;
      case 'health':
        resp = await publicHealthHandler();
        break;
      case 'health/pool':
        resp = await poolHealthHandler(request);
        break;
      case 'debug/cache':
        resp = await cacheDebugHandler(request);
        break;
      case 'debug/cache/reset':
        resp = await cacheResetDebugHandler(request);
        break;
      case 'debug/query-perf':
        resp = await queryPerfDebugHandler(request);
        break;
      case 'debug/query-perf/reset':
        resp = await queryPerfResetDebugHandler(request);
        break;
      case 'debug/query-perf/config':
        resp = (method.toUpperCase() === 'PUT')
          ? await queryPerfConfigUpdateDebugHandler(request)
          : await queryPerfConfigDebugHandler(request);
        break;
      case 'debug/rate-limits/reset': {
        // Admin-gated (mirrors every other debug/* handler).
        const { requireDebugAccess } = await import('@/features/admin/debugHandlers');
        const denied = await requireDebugAccess(request);
        if (denied) { resp = denied; break; }
        const { clearRateLimits } = await import('@/features/captcha/risk');
        clearRateLimits();
        resp = NextResponse.json({ success: true, message: 'Rate limits cleared' });
        break;
      }
      case 'content/health':
        resp = await detailedHealthHandler(request);
        break;

      // Workspace routes
      default:
        resp = NextResponse.json({ error: 'Internal route not implemented' }, { status: 501 });
    }
    } catch (err: any) {
      console.error(`[HANDLER] Internal route ${route.path} error:`, err?.message || err, err?.stack);
      // Event ID is deterministic per fault signature and recorded in
      // activity_events — the same error shows the same ID (so users quoting
      // it match what staff see) and it is findable in admin by that code.
      const syEventId = await systemFaultRef(
        `${method} ${route.path} ${err?.name || 'Error'}: ${err?.message || ''}`,
        session?.userId,
        {
          reason: 'unhandled',
          path: route.path,
          method,
          userAgent: request.headers.get('user-agent') || undefined,
          extra: { errorName: err?.name || 'Error' },
        },
      );
      console.error(`[HANDLER] System event ID for ${method} ${pathStr}: ${syEventId}`);
      if (/callback$/.test(route.path) && (request.headers.get('accept') || '').includes('text/html')) {
        // OAuth callbacks are browser navigations; a JSON 500 is a dead-end
        // page. Land the user back on the login screen with the same ref.
        const { getAccountsBaseUrl } = await import('@/config/app-urls');
        resp = NextResponse.redirect(`${getAccountsBaseUrl()}/login?error=oauth_callback_failed&ref=${encodeURIComponent(syEventId)}`);
      } else {
        resp = NextResponse.json(
          { error: 'Internal server error', eventId: syEventId },
          { status: 500, headers: { 'X-Event-Id': syEventId } },
        );
      }
    }
    // A handler that caught its own failure still returns a 5xx without an
    // ID ("Could not check email" style); attach the same deterministic,
    // recorded event ID so every server fault is referenceable and findable.
    if (resp.status >= 500) {
      try {
        const body = await resp.clone().json() as Record<string, unknown> | null;
        if (body && typeof body === 'object' && !body.eventId) {
          const code = await systemFaultRef(
            `${method} ${route.path} ${String(body.error || 'server error')}`,
            session?.userId,
            { reason: 'handled_5xx', path: route.path, method },
          );
          resp = NextResponse.json(
            { ...body, eventId: code },
            { status: resp.status, headers: { 'X-Event-Id': code } },
          );
        }
      } catch { /* non-JSON 5xx body — leave it untouched */ }
    }
    return addRateLimitHeaders(resp);
  }

  let userRole = 'guest';
  if (session?.userId) {
    try {
      // adminRole string is gone — the consolidated schema has a boolean.
      const user = await prisma.user.findUnique({
        where: { id: session.userId },
        select: { isAdmin: true } });
      userRole = user?.isAdmin ? 'admin' : 'member';
    } catch (e: any) {
      console.error('[HANDLER] DB query failed during role lookup:', e?.message);
      userRole = 'guest';
    }
  }
  if (!route.allowedRoles.includes(userRole)) {
    return jsonForbidden(`Your role '${userRole}' does not have access to this resource`);
  }

  let targetUrl: string;
  if (route.target) {
    const parsedTarget = new URL(route.target);
    const blockedHosts = ['localhost', '127.0.0.1', '0.0.0.0', '169.254.169.254', 'metadata.google.internal', 'metadata.internal', '100.100.100.200', '::1'];
    const blockedIpRanges = [/^10\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^169\.254\./, /^fe80:/i, /^fc/i, /^fd/i, /^::1$/];
    const hostname = parsedTarget.hostname.toLowerCase();
    const isTrustedTarget = trustedInternalOrigins().has(parsedTarget.origin);
    if (!isTrustedTarget) {
      if (blockedHosts.includes(hostname) || blockedIpRanges.some(r => r.test(hostname))) {
        return jsonForbidden('Proxy target not allowed');
      }
      if (/^[a-z0-9.-]+$/i.test(hostname) && !/^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)) {
        try {
          const { lookup } = await import('node:dns/promises');
          const resolved = await lookup(hostname, { all: true });
          const isPrivate = resolved.some(({ address }) =>
            blockedHosts.includes(address) ||
            blockedIpRanges.some(r => r.test(address))
          );
          if (isPrivate) {
            return jsonForbidden('Proxy target not allowed');
          }
        } catch {
          return jsonError('Proxy target could not be resolved', 400);
        }
      }
    }
    targetUrl = `${route.target}${request.nextUrl.search}`;
  } else {      const [subdomain, ...rest] = route.path.split('/');
    const targetBase = appUrl(subdomain, '/' + rest.join('/'));
    targetUrl = `${targetBase}${request.nextUrl.search}`;
  }

  const init: RequestInit = {
    method,
    headers: {
      ...(session?.userId && { 'x-user-id': session.userId }),
      'content-type': request.headers.get('content-type') || '' },
    body: method !== 'GET' && method !== 'HEAD' ? await request.text() : undefined };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  let upstreamResponse: Response;
  try {
    upstreamResponse = await fetch(targetUrl, { ...init, signal: controller.signal });
  } catch (e: any) {
    clearTimeout(timeout);
    if (e?.name === 'AbortError') {
      return NextResponse.json({ error: 'Gateway timeout — upstream server did not respond in time' }, { status: 504 });
    }
    throw e;
  }
  clearTimeout(timeout);
  const responseHeaders = new Headers(upstreamResponse.headers);
  const response = new NextResponse(await upstreamResponse.text(), {
    status: upstreamResponse.status,
    headers: responseHeaders });

  return addRateLimitHeaders(response);
}
