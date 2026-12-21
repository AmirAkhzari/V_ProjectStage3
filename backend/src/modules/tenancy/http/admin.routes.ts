import type { FastifyPluginAsync } from 'fastify';
import { requirePermission } from '../../../platform/auth/guards.js';
import { AppError } from '../../../platform/http/errors.js';
import { createCity, listCities, parseCity, parseCityPage } from '../application/cities.js';
import {
  getDistributorCities,
  parseCityIds,
  replaceDistributorCities,
} from '../application/distributorCities.js';
import { getDeliveryDraft } from '../application/deliveryDraft.js';
import { findDistributor } from '../application/getDistributor.js';
import { listDistributors, readDistributorListQuery } from '../application/listDistributors.js';
import {
  parseProfileUpdateBody,
  readOptionalIdempotencyKey,
  updateDistributorProfile,
} from '../application/updateDistributorProfile.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Admin surface for `tenancy`. B24 lists the visible tenants, B25 reads and B27 edits one tenant
 * profile (TEN-404-01, B27).
 */
export const adminRoutes: FastifyPluginAsync = async (app) => {
  app.get('/cities', { schema: { operationId: 'B29' } }, async (request) => {
    requirePermission(request, 'settings.manage');
    if (!request.tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    const page = parseCityPage(request.query);
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    return listCities(app.appDb, request.tenant, page);
  });
  app.post('/cities', { schema: { operationId: 'B30' } }, async (request) => {
    requirePermission(request, 'settings.manage');
    if (!request.tenant || !request.subject?.sub)
      throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    const name = parseCity(request.body);
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    return createCity(app.appDb, request.tenant, name, {
      id: request.subject.sub,
      role: request.staffRole ?? 'staff',
      ip: request.ip,
    });
  });

  app.get('/distributors', { schema: { operationId: 'B24' } }, async (request) => {
    requirePermission(request, 'distributors.view');
    const tenant = request.tenant;
    if (!tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    // Query parsing precedes the pool check so a malformed flag is always a 400, never a 503.
    const page = readDistributorListQuery(request.query);
    const pool = app.appDb;
    if (!pool) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    }
    return listDistributors(pool, tenant, page);
  });

  app.get('/distributors/:id', { schema: { operationId: 'B25' } }, async (request) => {
    requirePermission(request, 'distributors.view');
    const { id } = request.params as { id: string };
    const tenant = request.tenant;
    if (!tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    if (!UUID.test(id)) throw new AppError('NOT_FOUND', 404, 'Resource not found');
    const pool = app.appDb;
    if (!pool) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    }
    const distributor = await findDistributor(pool, tenant, id);
    if (!distributor) throw new AppError('NOT_FOUND', 404, 'Resource not found');
    const cities = await getDistributorCities(pool, tenant, id);
    const deliveryDraft = await getDeliveryDraft(pool, tenant, id);
    return { ...distributor, serviceCities: cities, deliveryDraft };
  });

  app.put('/distributors/:id/cities', { schema: { operationId: 'B28' } }, async (request) => {
    requirePermission(request, 'distributors.manage');
    if (!request.tenant || !request.subject?.sub)
      throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    const { id } = request.params as { id: string };
    const cityIds = parseCityIds(request.body);
    if (!app.appDb)
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    return replaceDistributorCities(app.appDb, request.tenant, id, cityIds, {
      id: request.subject.sub,
      role: request.staffRole ?? 'staff',
      ip: request.ip,
    });
  });

  app.put('/distributors/:id', { schema: { operationId: 'B27' } }, async (request) => {
    requirePermission(request, 'distributors.manage');
    const tenant = request.tenant;
    if (!tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    const { id } = request.params as { id: string };
    // Body parsing precedes the pool check so a malformed body is always a 400, never a 503.
    const { name, deliveryDraft } = parseProfileUpdateBody(request.body);
    const idempotencyKey = readOptionalIdempotencyKey(request.headers['idempotency-key']);
    const pool = app.appDb;
    if (!pool) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    }
    return updateDistributorProfile(pool, tenant, {
      id,
      name,
      ...(deliveryDraft ? { deliveryDraft } : {}),
      staffId: request.subject?.sub ?? '',
      staffRole: request.staffRole ?? 'staff',
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ip: request.ip,
    });
  });
};
