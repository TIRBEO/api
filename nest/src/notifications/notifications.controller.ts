import { All, Controller, Req, Res } from '@nestjs/common';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';
import type { NextRequest } from 'next/server';
import { runHandler } from '../next-adapter';
import {
  notificationChannelsHandler,
  notificationCategoriesHandler,
  notificationSummaryHandler,
  notificationTipsHandler,
} from '@/features/users/userHandlers';

/* Table-driven port of the legacy `notifications/prefs/*` dispatch (route.ts:849+).
 * These are prefsEndpoint(...) const handlers (GET/PUT a subset of UserPreferences).
 * Standalone notifications routes (app/api/notifications/push/subscribe, unread-count,
 * admin/notifications) live in their own files and are ported incrementally. */
const NOTIFICATION_ROUTES: Array<[string, (request: NextRequest) => Promise<Response>]> = [
  ['notifications/prefs/channels', notificationChannelsHandler],
  ['notifications/prefs/categories', notificationCategoriesHandler],
  ['notifications/prefs/summary', notificationSummaryHandler],
  ['notifications/prefs/tips', notificationTipsHandler],
];

const HANDLERS = new Map(NOTIFICATION_ROUTES);

@Controller('api')
export class NotificationsController {
  @All('notifications/*path')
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
