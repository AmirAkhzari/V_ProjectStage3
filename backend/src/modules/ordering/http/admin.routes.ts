import type { FastifyPluginAsync } from 'fastify';
import { requirePermission } from '../../../platform/auth/guards.js';
import { AppError } from '../../../platform/http/errors.js';
import { readIdempotencyKey } from '../../../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../../../platform/http/idempotencyPg.js';
import {
  parseOrderTransitionBody,
  requiredPermissionForOrderTransition,
  transitionOrder,
} from '../application/transitionOrder.js';

const serviceUnavailable = () =>
  new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', { retryAfter: 5 });

/** Admin surface for `ordering`. B9 handles order status transitions (`O6..O12`). */
export const adminRoutes: FastifyPluginAsync = async (app) => {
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
