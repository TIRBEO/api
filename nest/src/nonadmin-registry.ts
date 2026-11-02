import type { NextRequest } from 'next/server';
type Handler=(request:NextRequest,ctx?:any)=>Promise<Response>;
import type { ParamKey } from './admin/route-registry';

export type RouteModule=Partial<Record<'GET'|'POST'|'PUT'|'PATCH'|'DELETE',Handler>>;
export interface ParamEntry{pattern:RegExp;keys:ParamKey[];module:RouteModule;}
import * as M_account_export from '@/app/api/account/export/route';
import * as M_auth_limits from '@/app/api/auth/limits/route';
import * as M_auth_magic_link_verify from '@/app/api/auth/magic-link/verify/route';
import * as M_auth_oauth_merge from '@/app/api/auth/oauth/merge/route';
import * as M_auth_passkey_auth_options from '@/app/api/auth/passkey/auth-options/route';
import * as M_auth_passkey_list from '@/app/api/auth/passkey/list/route';
import * as M_auth_passkey_reauth_options from '@/app/api/auth/passkey/reauth-options/route';
import * as M_auth_passkey_reauth_verify from '@/app/api/auth/passkey/reauth-verify/route';
import * as M_auth_passkey_register from '@/app/api/auth/passkey/register/route';
import * as M_auth_passkey_verify from '@/app/api/auth/passkey/verify/route';
import * as M_auth_passkeys from '@/app/api/auth/passkeys/route';
import * as M_auth_reauth_send_code from '@/app/api/auth/reauth/send-code/route';
import * as M_auth_reauth_verify from '@/app/api/auth/reauth/verify/route';
import * as M_auth_remaining from '@/app/api/auth/remaining/route';
import * as M_cron_client_error from '@/app/api/cron/client-error/route';
import * as M_cron_digest from '@/app/api/cron/digest/route';
import * as M_cron_push_prune from '@/app/api/cron/push-prune/route';
import * as M_cron from '@/app/api/cron/route';
import * as M_cron_run from '@/app/api/cron/run/route';
import * as M_emails from '@/app/api/emails/route';
import * as M_media_uploads_complete from '@/app/api/media/uploads/complete/route';
import * as M_media_uploads from '@/app/api/media/uploads/route';
import * as M_notifications_prefs from '@/app/api/notifications/prefs/route';
import * as M_notifications_push from '@/app/api/notifications/push/route';
import * as M_notifications_push_subscribe from '@/app/api/notifications/push/subscribe/route';
import * as M_notifications_unread_count from '@/app/api/notifications/unread-count/route';
import * as M_public_app_config from '@/app/api/public/app-config/route';
import * as M_public_branding from '@/app/api/public/branding/route';
import * as M_public_landing from '@/app/api/public/landing/route';
import * as M_public_theme from '@/app/api/public/theme/route';
import * as M_pusher_auth from '@/app/api/pusher/auth/route';
import * as M_pushes from '@/app/api/pushes/route';
import * as M_queue_drain from '@/app/api/queue/drain/route';
import * as M_reco_events from '@/app/api/reco/events/route';
import * as M_security_backup_codes from '@/app/api/security/backup-codes/route';
import * as M_security_log from '@/app/api/security/log/route';
import * as M_telemetry_event from '@/app/api/telemetry/event/route';
import * as M_user_account_state from '@/app/api/user/account-state/route';
import * as M_user_activity_daily from '@/app/api/user/activity/daily/route';
import * as M_user_changes from '@/app/api/user/changes/route';
import * as M_user_deactivate from '@/app/api/user/deactivate/route';
import * as M_user_passkeys from '@/app/api/user/passkeys/route';
import * as M_user_passkeys_verify from '@/app/api/user/passkeys/verify/route';
import * as M_user_reactivate from '@/app/api/user/reactivate/route';
import * as M_webrtc_ice from '@/app/api/webrtc/ice/route';
import * as M_webrtc_moq from '@/app/api/webrtc/moq/route';
import * as M_auth_passkey__id_ from '@/app/api/auth/passkey/[id]/route';
import * as M_e_c__id_ from '@/app/api/e/c/[id]/route';
import * as M_e_o__id_ from '@/app/api/e/o/[id]/route';
import * as M_user_changes__id__answer from '@/app/api/user/changes/[id]/answer/route';
import * as M_user_changes__id_ from '@/app/api/user/changes/[id]/route';

export const NONADMIN_LITERAL: Array<[string, RouteModule]> = [
  ['account/export', M_account_export],
  ['auth/limits', M_auth_limits],
  ['auth/magic-link/verify', M_auth_magic_link_verify],
  ['auth/oauth/merge', M_auth_oauth_merge],
  ['auth/passkey/auth-options', M_auth_passkey_auth_options],
  ['auth/passkey/list', M_auth_passkey_list],
  ['auth/passkey/reauth-options', M_auth_passkey_reauth_options],
  ['auth/passkey/reauth-verify', M_auth_passkey_reauth_verify],
  ['auth/passkey/register', M_auth_passkey_register],
  ['auth/passkey/verify', M_auth_passkey_verify],
  ['auth/passkeys', M_auth_passkeys],
  ['auth/reauth/send-code', M_auth_reauth_send_code],
  ['auth/reauth/verify', M_auth_reauth_verify],
  ['auth/remaining', M_auth_remaining],
  ['cron/client-error', M_cron_client_error],
  ['cron/digest', M_cron_digest],
  ['cron/push-prune', M_cron_push_prune],
  ['cron', M_cron],
  ['cron/run', M_cron_run],
  ['emails', M_emails],
  ['media/uploads/complete', M_media_uploads_complete],
  ['media/uploads', M_media_uploads],
  ['notifications/prefs', M_notifications_prefs],
  ['notifications/push', M_notifications_push],
  ['notifications/push/subscribe', M_notifications_push_subscribe],
  ['notifications/unread-count', M_notifications_unread_count],
  ['public/app-config', M_public_app_config],
  ['public/branding', M_public_branding],
  ['public/landing', M_public_landing],
  ['public/theme', M_public_theme],
  ['pusher/auth', M_pusher_auth],
  ['pushes', M_pushes],
  ['queue/drain', M_queue_drain],
  ['reco/events', M_reco_events],
  ['security/backup-codes', M_security_backup_codes],
  ['security/log', M_security_log],
  ['telemetry/event', M_telemetry_event],
  ['user/account-state', M_user_account_state],
  ['user/activity/daily', M_user_activity_daily],
  ['user/changes', M_user_changes],
  ['user/deactivate', M_user_deactivate],
  ['user/passkeys', M_user_passkeys],
  ['user/passkeys/verify', M_user_passkeys_verify],
  ['user/reactivate', M_user_reactivate],
  ['webrtc/ice', M_webrtc_ice],
  ['webrtc/moq', M_webrtc_moq],
];

export const NONADMIN_PARAMS: ParamEntry[] = [
  { pattern: new RegExp('^auth/passkey/([^/]+)$'), keys: ['id'], module: M_auth_passkey__id_ },
  { pattern: new RegExp('^e/c/([^/]+)$'), keys: ['id'], module: M_e_c__id_ },
  { pattern: new RegExp('^e/o/([^/]+)$'), keys: ['id'], module: M_e_o__id_ },
  { pattern: new RegExp('^user/changes/([^/]+)/answer$'), keys: ['id'], module: M_user_changes__id__answer },
  { pattern: new RegExp('^user/changes/([^/]+)$'), keys: ['id'], module: M_user_changes__id_ },
];
