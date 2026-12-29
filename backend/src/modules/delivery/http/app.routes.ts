import type { FastifyPluginAsync } from 'fastify';
import { AppError } from '../../../platform/http/errors.js';
import { createMembershipApi } from '../../membership/api.js';
import { getAppDistributorSlots } from '../application/slots.js';

const membershipApi = createMembershipApi();

export const appRoutes: FastifyPluginAsync = async (app) => {
  app.get('/distributors/:id/slots', { schema: { operationId: 'A20' } }, async (request) => {
    if (!request.tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    const { id } = request.params as { id: string };
    return getAppDistributorSlots(app.appDb, membershipApi, request.tenant, id);
  });
};
