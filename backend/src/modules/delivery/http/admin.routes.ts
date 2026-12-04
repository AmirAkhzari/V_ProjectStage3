import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requirePermission } from '../../../platform/auth/guards.js';
import { AppError } from '../../../platform/http/errors.js';
import { readIdempotencyKey } from '../../../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../../../platform/http/idempotencyPg.js';
import {
  assertEmptyDecisionBody,
  decideDelivery,
  parseRejectionReason,
} from '../application/decideDelivery.js';
import {
  listAdminDeliveries,
  readAdminDeliveryListQuery,
} from '../application/listAdminDeliveries.js';

/**
 * Admin surface for `delivery`. B68 lists the tenant's delivery queue, B69 confirms a delivery whose
 * code C8 already validated (the only path that moves an order to `delivered`), and B70 rejects it
 * with a reason the driver can read. B10/B66/B67/B81 stay PENDING.
 *
 * The frozen 200s are `Placeholder`, so the response schema is the admin frontend's `Delivery`.
 * `verificationCode` is deliberately absent: the customer's code never reaches the admin panel.
 */
const adminDeliverySchema = z
  .object({
    id: z.uuid(),
    orderId: z.uuid(),
    orderNumber: z.string().min(1),
    distributorId: z.uuid(),
    driverId: z.uuid(),
    driverName: z.string(),
    sequence: z.number().int().positive(),
    status: z.enum(['assigned', 'awaiting_confirmation', 'confirmed', 'rejected', 'cancelled']),
    closedReason: z.enum(['order_cancelled', 'reassigned', 'unassigned']).nullable(),
    retailerName: z.string().min(1),
    city: z.string(),
    addressLabel: z.string().min(1),
    deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    deliverySlot: z.string().min(1),
    cartons: z.number().int().nonnegative(),
    orderStatus: z.string().min(1),
    assignedAt: z.string().datetime(),
    assignedByName: z.string(),
    submittedAt: z.string().datetime().nullable(),
    confirmedAt: z.string().datetime().nullable(),
    confirmedByName: z.string().nullable(),
    rejectedAt: z.string().datetime().nullable(),
    rejectedByName: z.string().nullable(),
    rejectionReason: z.string().nullable(),
    failedAttempts: z.number().int().nonnegative(),
  })
  .strict();

const serviceUnavailable = () =>
  new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', { retryAfter: 5 });

export const adminRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/deliveries',
    // B68 carries the retailer's name and address, so the group hook sets `cache-control: no-store`.
    { schema: { operationId: 'B68', response: { 200: z.array(adminDeliverySchema) } } },
    async (request) => {
      requirePermission(request, 'orders.view');
      const tenant = request.tenant;
      if (!tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      // Query parsing precedes the pool check so a malformed filter is always a 400, never a 503.
      const filters = readAdminDeliveryListQuery(request.query);
      if (!app.appDb) throw serviceUnavailable();
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      const deliveries = await listAdminDeliveries(
        { appDb: app.appDb, ...(identityPool ? { identityPool } : {}) },
        tenant,
        filters,
      );
      request.log.info(
        { operationId: 'B68', sub: request.subject?.sub, outcome: 'ok', rows: deliveries.length },
        'admin_deliveries',
      );
      return deliveries;
    },
  );

  app.post<{ Params: { id: string } }>(
    '/deliveries/:id/confirm',
    { schema: { operationId: 'B69', response: { 200: adminDeliverySchema } } },
    async (request) => {
      requirePermission(request, 'deliveries.confirm');
      const tenant = request.tenant;
      if (!tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      // Header and body precede the pool check so a malformed call is a 400, never a 503.
      const key = readIdempotencyKey(request.headers['idempotency-key']);
      assertEmptyDecisionBody(request.body);
      if (!app.appDb) throw serviceUnavailable();
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      const delivery = await decideDelivery(
        { appDb: app.appDb, ...(identityPool ? { identityPool } : {}) },
        tenant,
        app.deliveryIdempotency ?? new PgIdempotencyStore(app.appDb),
        {
          decision: 'confirm',
          deliveryId: request.params.id,
          key,
          staffId: request.subject?.sub ?? '',
          staffRole: request.staffRole ?? 'staff',
          ip: request.ip,
        },
      );
      request.log.info(
        { operationId: 'B69', sub: request.subject?.sub, outcome: 'ok' },
        'admin_delivery_confirm',
      );
      return delivery;
    },
  );

  app.post<{ Params: { id: string } }>(
    '/deliveries/:id/reject',
    { schema: { operationId: 'B70', response: { 200: adminDeliverySchema } } },
    async (request) => {
      requirePermission(request, 'deliveries.confirm');
      const tenant = request.tenant;
      if (!tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      const key = readIdempotencyKey(request.headers['idempotency-key']);
      const reason = parseRejectionReason(request.body);
      if (!app.appDb) throw serviceUnavailable();
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      const delivery = await decideDelivery(
        { appDb: app.appDb, ...(identityPool ? { identityPool } : {}) },
        tenant,
        app.deliveryIdempotency ?? new PgIdempotencyStore(app.appDb),
        {
          decision: 'reject',
          deliveryId: request.params.id,
          reason,
          key,
          staffId: request.subject?.sub ?? '',
          staffRole: request.staffRole ?? 'staff',
          ip: request.ip,
        },
      );
      request.log.info(
        { operationId: 'B70', sub: request.subject?.sub, outcome: 'ok' },
        'admin_delivery_reject',
      );
      return delivery;
    },
  );
};
