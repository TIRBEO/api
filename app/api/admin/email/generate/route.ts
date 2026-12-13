import { NextRequest } from 'next/server';
import { withPermission } from '@/features/auth/permission-guard';
import { adminEmailGenerateHandler } from '@/features/email/emailAdminHandlers';

/** POST /api/admin/email/generate — draft or rewrite mail copy with Gemini.
 *
 *  Body: { task, event, tone?, instruction?, targetLang?, source?, effort? }
 *  Reply: { ok, provider, copy: { subject, blocks } }
 *
 *  `notifications.send` is the power: the output is copy a staff member is
 *  about to send under the platform's name. The provider is the free Gemini
 *  tier, so no billing account is needed. Copy is returned to the composer,
 *  never sent by this route. */
export const POST = withPermission('notifications.send', async (request: NextRequest) =>
  adminEmailGenerateHandler(request));
