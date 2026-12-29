import type { FastifyPluginAsync } from 'fastify';
import { requirePermission } from '../../../platform/auth/guards.js';
import { AppError } from '../../../platform/http/errors.js';
import { listAdminCategories, readCategoryPage } from '../application/listAdminCategories.js';
import {
  listStockDrafts,
  readStockPatches,
  updateStockDrafts,
} from '../application/stockDrafts.js';
import {
  createProduct,
  getProduct,
  listProducts,
  readProductInput,
  readProductUpdate,
  updateProduct,
} from '../application/masterProducts.js';
import { listPublications } from '../application/listPublications.js';
import { executePublicationCommand } from '../application/publicationCommand.js';
import { pgPublicationTransaction } from '../infra/repositories/pgPublicationTransaction.js';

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

  app.get('/products', { schema: { operationId: 'B11' } }, async (request) => {
    requirePermission(request, 'products.view');
    if (!request.tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    const page = readCategoryPage(request.query);
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    return listProducts(app.appDb, request.tenant, page);
  });

  app.get('/products/:id', { schema: { operationId: 'B12' } }, async (request) => {
    requirePermission(request, 'products.view');
    if (!request.tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    const { id } = request.params as { id: string };
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      throw new AppError('NOT_FOUND', 404, 'Resource not found');
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    const found = await getProduct(app.appDb, request.tenant, id);
    if (!found) throw new AppError('NOT_FOUND', 404, 'Resource not found');
    return found;
  });

  app.post('/products', { schema: { operationId: 'B13' } }, async (request) => {
    requirePermission(request, 'products.manage');
    if (!request.tenant || !request.subject?.sub)
      throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    const input = readProductInput(request.body);
    const key = request.headers['idempotency-key'];
    if (key === undefined)
      throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 400, 'Idempotency key required');
    if (typeof key !== 'string' || key.length < 16 || key.length > 128)
      throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    return createProduct(app.appDb, request.tenant, input, key, {
      id: request.subject.sub,
      role: request.staffRole ?? 'staff',
      ip: request.ip,
    });
  });
  app.put('/products/:id', { schema: { operationId: 'B14' } }, async (request) => {
    requirePermission(request, 'products.manage');
    if (!request.tenant || !request.subject?.sub)
      throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    const { id } = request.params as { id: string };
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))
      throw new AppError('NOT_FOUND', 404, 'Resource not found');
    const { input, revision } = readProductUpdate(request.body);
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    return updateProduct(app.appDb, request.tenant, id, input, revision, {
      id: request.subject.sub,
      role: request.staffRole ?? 'staff',
      ip: request.ip,
    });
  });
  app.get('/stock', { schema: { operationId: 'B21' } }, async (request) => {
    requirePermission(request, 'stock.view');
    if (!request.tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    const page = readCategoryPage(request.query);
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    return listStockDrafts(app.appDb, request.tenant, page);
  });
  app.put('/stock', { schema: { operationId: 'B22' } }, async (request) => {
    requirePermission(request, 'stock.manage');
    if (!request.tenant || !request.subject?.sub)
      throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    const patches = readStockPatches(request.body);
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    return updateStockDrafts(app.appDb, request.tenant, patches, {
      id: request.subject.sub,
      role: request.staffRole ?? 'staff',
      ip: request.ip,
    });
  });

  app.get('/catalog/publications', { schema: { operationId: 'B84' } }, async (request) => {
    requirePermission(request, 'catalog.publish');
    if (!request.tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    return listPublications(app.appDb, request.tenant);
  });

  app.post('/catalog/publications', { schema: { operationId: 'B85' } }, async (request) => {
    requirePermission(request, 'catalog.publish');
    if (!request.tenant || !request.subject || !request.sessionSnapshot)
      throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    if (request.tenant.isPlatform || !request.tenant.distributorId)
      throw new AppError('FORBIDDEN', 403, 'Forbidden');
    const key = request.headers['idempotency-key'];
    if (key === undefined)
      throw new AppError('IDEMPOTENCY_KEY_REQUIRED', 400, 'Idempotency key required');
    if (typeof key !== 'string' || key.length < 16 || key.length > 128)
      throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    const port = pgPublicationTransaction(app.appDb, request.tenant);
    const body =
      request.body && typeof request.body === 'object' && !Array.isArray(request.body)
        ? {
            ...(request.body as Record<string, unknown>),
            distributorId: request.tenant.distributorId,
          }
        : request.body;
    return executePublicationCommand(
      port,
      {
        claims: request.subject,
        session: request.sessionSnapshot,
        scopeHeader: request.headers['x-scope-distributor'],
      },
      body,
      key,
    );
  });
};
