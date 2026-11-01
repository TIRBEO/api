import { All, Controller, Req, Res } from '@nestjs/common';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import { dispatchApiPath } from './api-dispatch';

/* Catch-all mounter for every standalone Next route module registered in the combined
 * admin + non-admin registry. Nest resolves routes by registration order, so this is added
 * LAST: the dedicated prefix controllers (auth/users/security/notifications/email/misc)
 * win first, and anything else under /api/ falls through here to an existing route module. */
@Controller('api')
export class ApiMountController {
  @All('*path')
  async dispatch(@Req() req: ExpressRequest, @Res() res: ExpressResponse): Promise<void> {
    const path = req.originalUrl.split('?')[0].replace(/^\/api\//, '');
    await dispatchApiPath(path, req.method, req, res);
  }
}
