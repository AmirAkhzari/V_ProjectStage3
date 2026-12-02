import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../../platform/http/errors.js';
import { getDriverProfile } from '../application/getDriverProfile.js';

/**
 * C4 response. The frozen contract's 200 is `Placeholder`, so the shape follows the driver
 * frontend's `DriverProfile`. The documented nulls have no backing column yet.
 */
const driverProfileResponseSchema = z
  .object({
    id: z.uuid(),
    username: z.string().min(1),
    name: z.null(),
    phone: z.string().nullable(),
    distributorId: z.uuid(),
    distributorName: z.string().nullable(),
    distributorPhone: z.null(),
    vehicle: z.null(),
  })
  .strict();

/** `delivery` driver surface. C4 is live; C5..C8 stay pending. */
export const driverRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/me',
    // C4 carries the driver phone, so the group hook sets `cache-control: no-store` for it.
    { schema: { operationId: 'C4', response: { 200: driverProfileResponseSchema } } },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant?.driverId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const identityPool = app.driverAuth?.identityPool;
      if (!identityPool) {
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }
      const profile = await getDriverProfile(
        { identityPool, ...(app.appDb ? { appDb: app.appDb } : {}) },
        tenant,
      );
      if (!profile) {
        request.log.info(
          { operationId: 'C4', sub: request.subject?.sub, outcome: 'not_found' },
          'driver_me',
        );
        throw new AppError('NOT_FOUND', 404, 'Resource not found');
      }
      request.log.info(
        { operationId: 'C4', sub: request.subject?.sub, outcome: 'ok' },
        'driver_me',
      );
      return profile;
    },
  );
};
