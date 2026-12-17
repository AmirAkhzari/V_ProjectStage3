import type { FastifyPluginAsync } from 'fastify';
import { requirePermission } from '../../../platform/auth/guards.js';
import { AppError } from '../../../platform/http/errors.js';
import { listAdminCategories, readCategoryPage } from '../application/listAdminCategories.js';

/** B18 reads the shared taxonomy. Product/stock writes remain unregistered until their slices are ready. */
export const adminRoutes: FastifyPluginAsync = async (app) => {
  app.get('/categories', { schema: { operationId: 'B18' } }, async (request) => {
    requirePermission(request, 'products.view');
    if (!request.tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    const page = readCategoryPage(request.query);
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    return listAdminCategories(app.appDb, request.tenant, page);
  });
};
