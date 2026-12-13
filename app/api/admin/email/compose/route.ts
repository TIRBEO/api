import { NextRequest } from 'next/server';
import { withPermission } from '@/features/auth/permission-guard';
import { adminEmailComposeHandler } from '@/features/email/emailAdminHandlers';

/** POST /api/admin/email/compose — send one of the two kinds of mail.
 *
 *  `notifications.send` is the power, because this puts words under the
 *  platform's name in someone's inbox.
 *
 *  Fixed mail  `{ kind: 'fixed', template: 'signup_otp', variables: { otp: '…' }, to: [...] }`
 *              Rendered from the built-in catalogue. No AI ever rewrites a code.
 *
 *  Variable    `{ kind: 'variable', event: 'new mapping feature', to: [...] }`
 *              The model writes it, in the same branded shell, and it still
 *              answers to each account's product-mail switch.
 *
 *  `send: true` sends; the default (false) only returns the finished HTML so a
 *  person can read it first. */
export const POST = withPermission('notifications.send', async (request: NextRequest) =>
  adminEmailComposeHandler(request));
