import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requirePermission } from '../../../platform/auth/guards.js';
import { AppError } from '../../../platform/http/errors.js';
import { readIdempotencyKey } from '../../../platform/http/idempotency.js';
import { PgIdempotencyStore } from '../../../platform/http/idempotencyPg.js';
import {
  createAdminDriver,
  getAdminDriver,
  listAdminDrivers,
  parseCreateDriverBody,
  parsePatchDriverBody,
  readAdminDriversQuery,
  updateAdminDriver,
} from '../application/adminDrivers.js';
import {
  assertEmptyDecisionBody,
  decideDelivery,
  parseRejectionReason,
} from '../application/decideDelivery.js';
import {
  listAdminDeliveries,
  readAdminDeliveryListQuery,
} from '../application/listAdminDeliveries.js';
import {
  assignDriverToOrder,
  cancelAdminDelivery,
  dispatchDriverRoute,
  parseAssignDriverBody,
  parseReorderRouteBody,
  reorderDriverRoute,
} from '../application/manageDeliveries.js';
import {
  getAdminSlotConfig,
  parseSlotConfigBody,
  saveAdminSlotConfig,
} from '../application/slots.js';

/**
 * Admin surface for `delivery`.
 * - B61..B64: driver directory, creation and profile/status updates.
 * - B10/B66/B67: order driver assignment, route sequence reorder, and batch packing->shipped dispatch.
 * - B68..B70/B81: tenant delivery queue, confirmation/rejection decisions, and active delivery cancellation.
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
    closedReason: z
      .enum(['order_cancelled', 'reassigned', 'unassigned', 'admin_cancelled'])
      .nullable(),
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

const driverVehicleSchema = z
  .object({
    type: z.string(),
    plate: z.string(),
  })
  .strict();

const driverSchema = z
  .object({
    id: z.uuid(),
    distributorId: z.uuid(),
    username: z.string().min(1),
    name: z.string(),
    phone: z.string(),
    vehicle: driverVehicleSchema.nullable(),
    active: z.boolean(),
    createdAt: z.string().datetime(),
    lastLoginAt: z.string().datetime().optional(),
    passwordUpdatedAt: z.string().datetime(),
  })
  .strict();

const driverListItemSchema = driverSchema
  .extend({
    distributorName: z.string(),
    today: z
      .object({
        total: z.number().int().nonnegative(),
        remaining: z.number().int().nonnegative(),
        awaiting: z.number().int().nonnegative(),
        confirmed: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();

export const adminOrderDeliverySummarySchema = z
  .object({
    id: z.uuid(),
    driverId: z.uuid(),
    driverName: z.string(),
    status: z.enum(['assigned', 'awaiting_confirmation', 'confirmed', 'rejected', 'cancelled']),
    sequence: z.number().int().positive(),
    submittedAt: z.string().datetime().nullable(),
    confirmedAt: z.string().datetime().nullable(),
    rejectionReason: z.string().nullable(),
  })
  .strict();

export const adminOrderSchema = z
  .object({
    id: z.uuid(),
    number: z.string().min(1),
    status: z.string().min(1),
    createdAt: z.string().datetime(),
    deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    deliverySlot: z.string().min(1),
    subtotal: z.number().int().nonnegative(),
    discount: z.number().int().nonnegative(),
    deliveryFee: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    distributorId: z.uuid(),
    distributorName: z.string(),
    retailerId: z.uuid(),
    retailerName: z.string().min(1),
    retailerPhone: z.string(),
    addressLabel: z.string().min(1),
    city: z.string(),
    items: z.array(
      z
        .object({
          productId: z.uuid(),
          name: z.string().min(1),
          qty: z.number().int().positive(),
          unitsPerCarton: z.number().int().positive(),
          unitPrice: z.number().int().nonnegative(),
          lineTotal: z.number().int().nonnegative(),
        })
        .strict(),
    ),
    paymentMethod: z.enum(['gateway', 'wallet']),
    paymentStatus: z.string().min(1),
    events: z.array(
      z
        .object({
          status: z.string().min(1),
          at: z.string().datetime(),
          note: z.string().optional(),
        })
        .strict(),
    ),
    cancelReason: z.string().optional(),
    delivery: adminOrderDeliverySummarySchema.nullable(),
  })
  .strict();

const notFound = () => new AppError('NOT_FOUND', 404, 'Resource not found');
const serviceUnavailable = () =>
  new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', { retryAfter: 5 });

export const adminRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/drivers',
    { schema: { operationId: 'B61', response: { 200: z.array(driverListItemSchema) } } },
    async (request) => {
      requirePermission(request, 'drivers.view');
      const tenant = request.tenant;
      if (!tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      const query = readAdminDriversQuery(request.query);
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      if (!app.appDb || !identityPool) throw serviceUnavailable();
      const drivers = await listAdminDrivers(
        { appDb: app.appDb, identity: { identityPool } },
        tenant,
        query,
      );
      request.log.info(
        { operationId: 'B61', sub: request.subject?.sub, outcome: 'ok', rows: drivers.length },
        'admin_drivers',
      );
      return drivers;
    },
  );

  app.get<{ Params: { id: string } }>(
    '/drivers/:id',
    { schema: { operationId: 'B62', response: { 200: driverListItemSchema } } },
    async (request) => {
      requirePermission(request, 'drivers.view');
      const tenant = request.tenant;
      if (!tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      if (!app.appDb || !identityPool) throw serviceUnavailable();
      const driver = await getAdminDriver(
        { appDb: app.appDb, identity: { identityPool } },
        tenant,
        request.params.id,
      );
      if (!driver) throw notFound();
      request.log.info(
        { operationId: 'B62', sub: request.subject?.sub, outcome: 'ok' },
        'admin_driver_detail',
      );
      return driver;
    },
  );

  app.post(
    '/drivers',
    { schema: { operationId: 'B63', response: { 200: driverSchema } } },
    async (request) => {
      requirePermission(request, 'drivers.manage');
      const tenant = request.tenant;
      if (!tenant || !request.subject) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const body = parseCreateDriverBody(request.body);
      const runtime = app.driverAuth;
      if (!app.appDb || !runtime?.identityPool || !runtime.hasher || !runtime.breachedPassword) {
        throw serviceUnavailable();
      }
      const driver = await createAdminDriver(
        {
          appDb: app.appDb,
          identity: {
            identityPool: runtime.identityPool,
            hasher: runtime.hasher,
            authority: runtime.authority,
            log: runtime.log,
            breachedPassword: runtime.breachedPassword,
          },
        },
        tenant,
        body,
        { staffId: request.subject.sub, staffRole: request.staffRole ?? 'staff', ip: request.ip },
      );
      request.log.info(
        { operationId: 'B63', sub: request.subject.sub, outcome: 'ok' },
        'admin_driver_create',
      );
      return driver;
    },
  );

  app.patch<{ Params: { id: string } }>(
    '/drivers/:id',
    { schema: { operationId: 'B64', response: { 200: driverSchema } } },
    async (request) => {
      requirePermission(request, 'drivers.manage');
      const tenant = request.tenant;
      if (!tenant || !request.subject) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const body = parsePatchDriverBody(request.body, request.params.id);
      const runtime = app.driverAuth;
      const identityPool = runtime?.identityPool ?? app.otpAuth?.identityPool;
      if (!app.appDb || !identityPool) throw serviceUnavailable();
      const driver = await updateAdminDriver(
        {
          appDb: app.appDb,
          identity: {
            identityPool,
            ...(runtime?.authority ? { authority: runtime.authority } : {}),
            ...(runtime?.log ? { log: runtime.log } : {}),
          },
        },
        tenant,
        request.params.id,
        body,
        { staffId: request.subject.sub, staffRole: request.staffRole ?? 'staff', ip: request.ip },
      );
      request.log.info(
        { operationId: 'B64', sub: request.subject.sub, outcome: 'ok' },
        'admin_driver_update',
      );
      return driver;
    },
  );

  app.put<{ Params: { id: string } }>(
    '/orders/:id/driver',
    { schema: { operationId: 'B10', response: { 200: adminOrderSchema } } },
    async (request) => {
      requirePermission(request, 'deliveries.assign');
      const tenant = request.tenant;
      if (!tenant || !request.subject) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const key = readIdempotencyKey(request.headers['idempotency-key']);
      const driverId = parseAssignDriverBody(request.body);
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      if (!app.appDb || !identityPool) throw serviceUnavailable();
      const order = await assignDriverToOrder(
        { appDb: app.appDb, identityPool },
        tenant,
        app.deliveryIdempotency ?? new PgIdempotencyStore(app.appDb),
        {
          orderId: request.params.id,
          driverId,
          key,
          staffId: request.subject.sub,
          staffRole: request.staffRole ?? 'staff',
          ip: request.ip,
        },
      );
      request.log.info(
        { operationId: 'B10', sub: request.subject.sub, outcome: 'ok' },
        'admin_order_assign_driver',
      );
      return order;
    },
  );

  app.put<{ Params: { id: string } }>(
    '/drivers/:id/route',
    {
      schema: {
        operationId: 'B66',
        response: { 200: z.object({ deliveryIds: z.array(z.uuid()) }).strict() },
      },
    },
    async (request) => {
      requirePermission(request, 'deliveries.assign');
      const tenant = request.tenant;
      if (!tenant || !request.subject) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const deliveryIds = parseReorderRouteBody(request.body);
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      if (!app.appDb || !identityPool) throw serviceUnavailable();
      const result = await reorderDriverRoute({ appDb: app.appDb, identityPool }, tenant, {
        driverId: request.params.id,
        deliveryIds,
        staffId: request.subject.sub,
        staffRole: request.staffRole ?? 'staff',
        ip: request.ip,
      });
      request.log.info(
        { operationId: 'B66', sub: request.subject.sub, outcome: 'ok' },
        'admin_driver_route_reorder',
      );
      return result;
    },
  );

  app.post<{ Params: { id: string } }>(
    '/drivers/:id/dispatch',
    {
      schema: {
        operationId: 'B67',
        response: { 200: z.object({ shipped: z.number().int().nonnegative() }).strict() },
      },
    },
    async (request) => {
      requirePermission(request, 'orders.update');
      const tenant = request.tenant;
      if (!tenant || !request.subject) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const key = readIdempotencyKey(request.headers['idempotency-key']);
      assertEmptyDecisionBody(request.body);
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      if (!app.appDb || !identityPool) throw serviceUnavailable();
      const result = await dispatchDriverRoute(
        { appDb: app.appDb, identityPool },
        tenant,
        app.deliveryIdempotency ?? new PgIdempotencyStore(app.appDb),
        {
          driverId: request.params.id,
          key,
          staffId: request.subject.sub,
          staffRole: request.staffRole ?? 'staff',
          ip: request.ip,
        },
      );
      request.log.info(
        { operationId: 'B67', sub: request.subject.sub, outcome: 'ok', shipped: result.shipped },
        'admin_driver_dispatch',
      );
      return result;
    },
  );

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

  app.post<{ Params: { id: string } }>(
    '/deliveries/:id/cancel',
    { schema: { operationId: 'B81', response: { 200: adminDeliverySchema } } },
    async (request) => {
      requirePermission(request, 'deliveries.assign');
      const tenant = request.tenant;
      if (!tenant || !request.subject) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const key = readIdempotencyKey(request.headers['idempotency-key']);
      // Validate reason before pool check so malformed requests return 400/422, not 503.
      parseRejectionReason(request.body);
      if (!app.appDb) throw serviceUnavailable();
      const identityPool = app.driverAuth?.identityPool ?? app.otpAuth?.identityPool;
      const delivery = await cancelAdminDelivery(
        { appDb: app.appDb, ...(identityPool ? { identityPool } : {}) },
        tenant,
        app.deliveryIdempotency ?? new PgIdempotencyStore(app.appDb),
        {
          deliveryId: request.params.id,
          body: request.body,
          key,
          staffId: request.subject.sub,
          staffRole: request.staffRole ?? 'staff',
          ip: request.ip,
        },
      );
      request.log.info(
        { operationId: 'B81', sub: request.subject.sub, outcome: 'ok' },
        'admin_delivery_cancel',
      );
      return delivery;
    },
  );

  app.get<{ Params: { id: string } }>(
    '/distributors/:id/slots',
    { schema: { operationId: 'B54' } },
    async (request) => {
      requirePermission(request, 'delivery.manage');
      if (!request.tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      if (!app.appDb) throw serviceUnavailable();
      return getAdminSlotConfig(app.appDb, request.tenant, request.params.id);
    },
  );

  app.put<{ Params: { id: string } }>(
    '/distributors/:id/slots',
    { schema: { operationId: 'B55' } },
    async (request) => {
      requirePermission(request, 'delivery.manage');
      if (!request.tenant) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      const input = parseSlotConfigBody(request.body);
      if (!app.appDb) throw serviceUnavailable();
      return saveAdminSlotConfig(app.appDb, request.tenant, request.params.id, input);
    },
  );
};
