import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../../platform/http/errors.js';
import {
  listDriverNotifications,
  markDriverNotificationsRead,
} from '../application/driverNotifications.js';

/** Mirrors `DriverNotification` in the driver frontend; the list itself is bounded in the app layer. */
const notificationSchema = z
  .object({
    id: z.uuid(),
    kind: z.string().min(1),
    title: z.string(),
    body: z.string(),
    deliveryId: z.uuid().nullable(),
    createdAt: z.string().datetime(),
    readAt: z.string().datetime().nullable(),
  })
  .strict();

/** C10 body: `null` (or no body at all) means every unread row; a list is capped at 200 ids. */
const readBody = z.object({ ids: z.array(z.uuid()).max(200).nullable() }).strict();

const readResponse = z.object({ updated: z.number().int().nonnegative() }).strict();

const serviceUnavailable = () =>
  new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', { retryAfter: 5 });

/** C9/C10 driver notifications: the only scope is the session driver (RLS `app.driver_id`). */
export const driverRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/notifications',
    { schema: { operationId: 'C9', response: { 200: z.array(notificationSchema) } } },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant?.driverId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      if (!app.appDb) throw serviceUnavailable();
      const notifications = await listDriverNotifications(app.appDb, tenant);
      request.log.info(
        {
          operationId: 'C9',
          sub: request.subject?.sub,
          outcome: 'ok',
          count: notifications.length,
        },
        'driver_notifications',
      );
      return notifications;
    },
  );
  app.post(
    '/notifications/read',
    { schema: { operationId: 'C10', response: { 200: readResponse } } },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant?.driverId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      if (!app.appDb) throw serviceUnavailable();
      const parsed = readBody.safeParse(request.body ?? { ids: null });
      if (!parsed.success) {
        throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
      }
      const updated = await markDriverNotificationsRead(app.appDb, tenant, parsed.data.ids);
      request.log.info(
        { operationId: 'C10', sub: request.subject?.sub, outcome: 'ok', updated },
        'driver_notifications_read',
      );
      return { updated };
    },
  );
};
