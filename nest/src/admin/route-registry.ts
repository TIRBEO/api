import type { NextRequest } from 'next/server';
import * as Admin2fa from '@/app/api/admin/2fa/route';
import * as AdminActivity from '@/app/api/admin/activity/route';
import * as AdminAnalytics from '@/app/api/admin/analytics/route';
import * as AdminAnnouncements from '@/app/api/admin/announcements/route';
import * as AdminAnnAudiences from '@/app/api/admin/announcements/audiences/route';
import * as AdminAnnOpens from '@/app/api/admin/announcements/opens/route';
import * as AdminAnnStats from '@/app/api/admin/announcements/stats/route';
import * as AdminAnnUsers from '@/app/api/admin/announcements/users/route';
import * as AdminAppeals from '@/app/api/admin/appeals/route';
import * as AdminAppealById from '@/app/api/admin/appeals/[id]/route';
import * as AdminAudit from '@/app/api/admin/audit/route';
import * as AdminAuthorize from '@/app/api/admin/authorize/route';
import * as AdminChangePassword from '@/app/api/admin/change-password/route';
import * as AdminCheckSetup from '@/app/api/admin/check-setup/route';
import * as AdminDash from '@/app/api/admin/dash/route';
import * as AdminDevices from '@/app/api/admin/devices/route';
import * as AdminDevicesSummary from '@/app/api/admin/devices/summary/route';
import * as AdminEmailConfig from '@/app/api/admin/email/config/route';
import * as AdminEmailSend from '@/app/api/admin/email/send/route';
import * as AdminEmailTemplates from '@/app/api/admin/email/templates/route';
import * as AdminEmailTemplateById from '@/app/api/admin/email/templates/[id]/route';
import * as AdminHeartbeat from '@/app/api/admin/heartbeat/route';
import * as AdminMonitorCatchAll from '@/app/api/admin/monitor/[[...action]]/route';
import * as AdminLogin from '@/app/api/admin/login/route';
import * as AdminLogout from '@/app/api/admin/logout/route';
import * as AdminMaintenance from '@/app/api/admin/maintenance/route';
import * as AdminMe from '@/app/api/admin/me/route';
import * as AdminMeAppearance from '@/app/api/admin/me/appearance/route';
import * as AdminNotifications from '@/app/api/admin/notifications/route';
import * as AdminNotificationsById from '@/app/api/admin/notifications/[id]/route';
import * as AdminNotificationsPrefs from '@/app/api/admin/notifications/prefs/route';
import * as AdminPasskeyOptions from '@/app/api/admin/passkey/options/route';
import * as AdminPasskeys from '@/app/api/admin/passkeys/route';
import * as AdminPasskeyVerify from '@/app/api/admin/passkey/verify/route';
import * as AdminPush from '@/app/api/admin/push/route';
import * as AdminRateLimits from '@/app/api/admin/rate-limits/route';
import * as AdminSearch from '@/app/api/admin/search/route';
import * as AdminSecBlocks from '@/app/api/admin/security/blocks/route';
import * as AdminSecEvents from '@/app/api/admin/security/events/route';
import * as AdminSecScore from '@/app/api/admin/security/score/route';
import * as AdminSeed from '@/app/api/admin/seed/route';
import * as AdminSessions from '@/app/api/admin/sessions/route';
import * as AdminSignIns from '@/app/api/admin/sign-ins/route';
import * as AdminStaff from '@/app/api/admin/staff/route';
import * as AdminStaffRoles from '@/app/api/admin/staff/roles/route';
import * as AdminGroups from '@/app/api/admin/groups/route';
import * as AdminGroupById from '@/app/api/admin/groups/[id]/route';
import * as AdminGroupMemberById from '@/app/api/admin/groups/[id]/members/[memberId]/route';
import * as AdminOrgUnits from '@/app/api/admin/org-units/route';
import * as AdminOrgUnitById from '@/app/api/admin/org-units/[id]/route';
import * as AdminOrgUnitAssign from '@/app/api/admin/org-units/[id]/assign/route';
import * as AdminApiKeys from '@/app/api/admin/api-keys/route';
import * as AdminApiKeyById from '@/app/api/admin/api-keys/[id]/route';
import * as AdminStats from '@/app/api/admin/stats/route';
import * as AdminSupport from '@/app/api/admin/support/route';
import { adminFeedbackHandler } from '@/features/feedback/feedbackHandlers';
import * as AdminSupportByRef from '@/app/api/admin/support/[ref]/route';
import * as AdminDeviceById from '@/app/api/admin/devices/[id]/route';
import * as AdminSessionById from '@/app/api/admin/sessions/[id]/route';
import * as AdminPasskeyById from '@/app/api/admin/passkeys/[id]/route';
import * as AdminPushById from '@/app/api/admin/push/[id]/route';
import * as AdminSecBlockTarget from '@/app/api/admin/security/blocks/[targetType]/[targetId]/route';
import * as AdminUsersCatchAll from '@/app/api/admin/users/[[...action]]/route';
import * as AdminUserPassword from '@/app/api/admin/users/[id]/password/route';
import * as AdminVerificationLimits from '@/app/api/admin/verification-limits/route';
import * as AdminVerify2fa from '@/app/api/admin/verify-2fa/route';

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Handler = (request: NextRequest, ctx?: any) => Promise<Response>;
type RouteModule = Partial<Record<Method, Handler>>;

/* Literal admin paths -> their existing Next route module. Dispatch is by exact path +
 * HTTP method through the bridge in admin.controller.ts. */
export const ADMIN_LITERAL: Array<[string, RouteModule]> = [
  ['admin/2fa', Admin2fa],
  ['admin/activity', AdminActivity],
  ['admin/analytics', AdminAnalytics],
  ['admin/announcements', AdminAnnouncements],
  ['admin/announcements/audiences', AdminAnnAudiences],
  ['admin/announcements/opens', AdminAnnOpens],
  ['admin/announcements/stats', AdminAnnStats],
  ['admin/announcements/users', AdminAnnUsers],
  ['admin/appeals', AdminAppeals],
  ['admin/audit', AdminAudit],
  ['admin/authorize', AdminAuthorize],
  ['admin/change-password', AdminChangePassword],
  ['admin/check-setup', AdminCheckSetup],
  ['admin/dash', AdminDash],
  ['admin/devices', AdminDevices],
  ['admin/devices/summary', AdminDevicesSummary],
  ['admin/email/config', AdminEmailConfig],
  ['admin/email/send', AdminEmailSend],
  ['admin/email/templates', AdminEmailTemplates],
  ['admin/heartbeat', AdminHeartbeat],
  ['admin/login', AdminLogin],
  ['admin/logout', AdminLogout],
  ['admin/maintenance', AdminMaintenance],
  ['admin/me', AdminMe],
  ['admin/me/appearance', AdminMeAppearance],
  ['admin/notifications', AdminNotifications],
  ['admin/notifications/prefs', AdminNotificationsPrefs],
  ['admin/passkey/options', AdminPasskeyOptions],
  ['admin/passkeys', AdminPasskeys],
  ['admin/passkey/verify', AdminPasskeyVerify],
  ['admin/push', AdminPush],
  ['admin/rate-limits', AdminRateLimits],
  ['admin/search', AdminSearch],
  ['admin/security/blocks', AdminSecBlocks],
  ['admin/security/events', AdminSecEvents],
  ['admin/security/score', AdminSecScore],
  ['admin/seed', AdminSeed],
  ['admin/sessions', AdminSessions],
  ['admin/sign-ins', AdminSignIns],
  ['admin/staff', AdminStaff],
  ['admin/staff/roles', AdminStaffRoles],
  ['admin/groups', AdminGroups],
  ['admin/org-units', AdminOrgUnits],
  ['admin/api-keys', AdminApiKeys],
  ['admin/stats', AdminStats],
  ['admin/feedback', { GET: adminFeedbackHandler }],
  ['admin/support', AdminSupport],
  ['admin/verification-limits', AdminVerificationLimits],
  ['admin/verify-2fa', AdminVerify2fa],
];

/* Param routes: matched by regex over the path; captures become the `params` object the
 * Next handler expects ({ id }, { ref }, { targetType, targetId }). A `rest` key captures
 * its group split on '/' — that is how Next models optional catch-all segments. */
export type ParamKey = string | { name: string; rest?: boolean };

export interface AdminParamEntry {
  pattern: RegExp;
  keys: ParamKey[];
  module: RouteModule;
}

/* Ordered by specificity. Each entry's regex must fully match the path (after /api/) and
 * its `keys` line up with the capture groups so we can rebuild Next's `{ params }`. */
export const ADMIN_PARAMS: AdminParamEntry[] = [
  // Two-segment param routes first — their exact shape cannot be swallowed by
  // the single-segment entries below.
  { pattern: /^admin\/groups\/([^/]+)\/members\/([^/]+)$/, keys: ['id', 'memberId'], module: AdminGroupMemberById },
  { pattern: /^admin\/org-units\/([^/]+)\/assign$/, keys: ['id'], module: AdminOrgUnitAssign },
  { pattern: /^admin\/email\/templates\/([^/]+)$/, keys: ['id'], module: AdminEmailTemplateById },
  { pattern: /^admin\/appeals\/([^/]+)$/, keys: ['id'], module: AdminAppealById },
  { pattern: /^admin\/groups\/([^/]+)$/, keys: ['id'], module: AdminGroupById },
  { pattern: /^admin\/org-units\/([^/]+)$/, keys: ['id'], module: AdminOrgUnitById },
  { pattern: /^admin\/api-keys\/([^/]+)$/, keys: ['id'], module: AdminApiKeyById },
  { pattern: /^admin\/devices\/([^/]+)$/, keys: ['id'], module: AdminDeviceById },
  { pattern: /^admin\/sessions\/([^/]+)$/, keys: ['id'], module: AdminSessionById },
  { pattern: /^admin\/passkeys\/([^/]+)$/, keys: ['id'], module: AdminPasskeyById },
  { pattern: /^admin\/push\/([^/]+)$/, keys: ['id'], module: AdminPushById },
  { pattern: /^admin\/support\/([^/]+)$/, keys: ['ref'], module: AdminSupportByRef },
  { pattern: /^admin\/security\/blocks\/([^/]+)\/([^/]+)$/, keys: ['targetType', 'targetId'], module: AdminSecBlockTarget },
  // Single-segment param routes must be tried before the optional catch-alls below,
  // whose first ([^/]+) group would otherwise swallow e.g. admin/users/<id>/password.
  { pattern: /^admin\/notifications\/([^/]+)$/, keys: ['id'], module: AdminNotificationsById },
  { pattern: /^admin\/users\/([^/]+)\/password$/, keys: ['id'], module: AdminUserPassword },
  // Optional catch-alls: action is Next's string[] (possibly empty).
  { pattern: /^admin\/monitor(?:\/(.*))?$/, keys: [{ name: 'action', rest: true }], module: AdminMonitorCatchAll },
  { pattern: /^admin\/users(?:\/(.*))?$/, keys: [{ name: 'action', rest: true }], module: AdminUsersCatchAll },
];
