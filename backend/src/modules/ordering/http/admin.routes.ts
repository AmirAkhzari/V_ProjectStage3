import type { FastifyPluginAsync } from 'fastify';
import { requirePermission } from '../../../platform/auth/guards.js';
import { AppError } from '../../../platform/http/errors.js';
import { readIdempotencyKey } from '../../../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../../../platform/http/idempotencyPg.js';
import {
  getAdminOrder,
  listAdminOrders,
  listAdminRetailerOrders,
  parseAdminOrderFilters,
} from '../application/listAdminOrders.js';
import {
  parseOrderTransitionBody,
  requiredPermissionForOrderTransition,
  transitionOrder,
} from '../application/transitionOrder.js';

const serviceUnavailable = () =>
  new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', { retryAfter: 5 });

/** Admin surface for `ordering`: B7/B8/B37 reads and B9 order status transitions (`O6..O12`). */
export const adminRoutes: FastifyPluginAsync = async (app) => {
  app.get('/orders', { schema: { operationId: 'B7' } }, async (request) => {
    const tenant = request.tenant;
    if (!tenant || !request.subject) {
      throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    }
    requirePermission(request, 'orders.view');
    const filters = parseAdminOrderFilters(request.query);
    if (!app.appDb) throw serviceUnavailable();
    const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
    const orders = await listAdminOrders(
      { appDb: app.appDb, ...(identityPool ? { identityPool } : {}) },
      tenant,
      filters,
    );
    request.log.info(
      { operationId: 'B7', sub: request.subject.sub, outcome: 'ok', count: orders.length },
      'admin_orders_list',
    );
    return orders;
  });

  app.get<{ Params: { id: string } }>(
    '/orders/:id',
    { schema: { operationId: 'B8' } },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant || !request.subject) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      requirePermission(request, 'orders.view');
      if (!app.appDb) throw serviceUnavailable();
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      const order = await getAdminOrder(
        { appDb: app.appDb, ...(identityPool ? { identityPool } : {}) },
        tenant,
        request.params.id,
      );
      request.log.info(
        { operationId: 'B8', sub: request.subject.sub, outcome: 'ok', orderId: order.id },
        'admin_order_detail',
      );
      return order;
    },
  );

  app.get<{ Params: { id: string } }>(
    '/retailers/:id/orders',
    { schema: { operationId: 'B37' } },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant || !request.subject) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      requirePermission(request, 'retailers.view');
      if (!app.appDb) throw serviceUnavailable();
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      const orders = await listAdminRetailerOrders(
        { appDb: app.appDb, ...(identityPool ? { identityPool } : {}) },
        tenant,
        request.params.id,
      );
      request.log.info(
        { operationId: 'B37', sub: request.subject.sub, outcome: 'ok', count: orders.length },
        'admin_retailer_orders',
      );
      return orders;
    },
  );

  app.post<{ Params: { id: string } }>(
    '/orders/:id/transition',
    { schema: { operationId: 'B9' } },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant || !request.subject) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const key = readIdempotencyKey(request.headers['idempotency-key']);
      const parsed = parseOrderTransitionBody(request.body);
      requirePermission(request, requiredPermissionForOrderTransition(parsed.status));
      if (!app.appDb) throw serviceUnavailable();
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      const order = await transitionOrder(
        { appDb: app.appDb, ...(identityPool ? { identityPool } : {}) },
        tenant,
        app.deliveryIdempotency ?? new PgIdempotencyStore(app.appDb),
        {
          orderId: request.params.id,
          target: parsed.status,
          ...(parsed.note !== undefined ? { note: parsed.note } : {}),
          key,
          staffId: request.subject.sub,
          staffRole: request.staffRole ?? 'staff',
          ip: request.ip,
        },
      );
      request.log.info(
        { operationId: 'B9', sub: request.subject.sub, outcome: 'ok', status: order.status },
        'admin_order_transition',
      );
      return order;
    },
  );
};
