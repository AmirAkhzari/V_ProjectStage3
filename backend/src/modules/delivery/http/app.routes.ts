import type { FastifyPluginAsync } from 'fastify';
import { AppError } from '../../../platform/http/errors.js';

export const appRoutes: FastifyPluginAsync = async (app) => {
  app.get('/distributors/:id/slots', { schema: { operationId: 'A20' } }, async (request) => {
    if (!request.tenant?.shopkeeperId) {
      throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    }
    // A hidden or missing slot configuration must never become a default schedule.
    // Keep this route unavailable until access and availability are redesigned.
    throw new AppError('SERVICE_UNAVAILABLE', 503, 'Delivery slots are not available', {
      retryAfter: 60,
    });
  });
};
