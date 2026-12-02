import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { PgIdempotencyStore } from '../../../platform/http/idempotencyPg.js';
import { AppError } from '../../../platform/http/errors.js';
import { getDriverProfile } from '../application/getDriverProfile.js';
import { getDriverTask, VERIFY_BLOCKED_REASONS } from '../application/getDriverTask.js';
import { getDriverToday } from '../application/getDriverToday.js';
import { HISTORY_STATUSES, listDriverDeliveries } from '../application/listDriverDeliveries.js';
import {
  readIdempotencyKey,
  submitDeliveryCode,
  type VerifyOutcome,
} from '../application/submitDeliveryCode.js';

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

const shopSchema = z
  .object({
    name: z.string().min(1),
    phone: z.string().nullable(),
    address: z.string().min(1),
    city: z.string().nullable(),
    lat: z.number().nullable(),
    lng: z.number().nullable(),
  })
  .strict();

/** C5 `DriverStop`, aligned with the driver frontend; `deliveryDate` is `YYYY-MM-DD`. */
const driverStopSchema = z
  .object({
    id: z.uuid(),
    sequence: z.number().int().positive(),
    orderId: z.uuid(),
    orderNumber: z.string().min(1),
    orderStatus: z.string().min(1),
    status: z.string().min(1),
    closedReason: z.string().nullable(),
    shop: shopSchema,
    deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    deliverySlot: z.string().min(1),
    itemsCount: z.number().int().nonnegative(),
    cartons: z.number().int().nonnegative(),
    assignedAt: z.string().datetime(),
    submittedAt: z.string().datetime().nullable(),
    confirmedAt: z.string().datetime().nullable(),
    rejectedAt: z.string().datetime().nullable(),
    rejectionReason: z.string().nullable(),
    updatedAt: z.string().datetime(),
  })
  .strict();

const todayResponseSchema = z
  .object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    stats: z
      .object({
        total: z.number().int().nonnegative(),
        confirmed: z.number().int().nonnegative(),
        awaiting: z.number().int().nonnegative(),
        remaining: z.number().int().nonnegative(),
      })
      .strict(),
    stops: z.array(driverStopSchema),
  })
  .strict();

/** C6 query. `scope` is the only value the driver app sends; the frozen contract keeps it a string. */
const historyQuery = z.object({
  scope: z.literal('history').optional(),
  status: z.enum(HISTORY_STATUSES).optional(),
});

const deliveryItemSchema = z
  .object({
    id: z.uuid(),
    name: z.string().min(1),
    qty: z.number().int().positive(),
    unitsPerCarton: z.number().int().positive(),
  })
  .strict();

/** C7 `DriverTask`: the stop plus items, instructions and the verification state. */
const driverTaskSchema = driverStopSchema
  .extend({
    items: z.array(deliveryItemSchema),
    instructions: z.string().nullable(),
    verification: z
      .object({
        codeLength: z.number().int().nonnegative(),
        canSubmitCode: z.boolean(),
        blockedReason: z.enum(VERIFY_BLOCKED_REASONS).nullable(),
        attemptsRemaining: z.number().int().nonnegative(),
        lockedUntil: z.string().datetime().nullable(),
      })
      .strict(),
  })
  .strict();

/** C8 body: the digits the customer reads out; the frontend already converts Persian digits. */
const verificationBody = z.object({ code: z.string().regex(/^\d{1,12}$/) }).strict();

const VERIFY_FAILURE_OUTCOMES = [
  'invalid',
  'rate_limited',
  'already_submitted',
  'already_confirmed',
  'order_cancelled',
  'not_assigned',
  'not_dispatched',
] as const satisfies readonly Exclude<VerifyOutcome, 'valid'>[];

/** C8 response: the frontend's `SubmitCodeResult` union, every branch a 200 body. */
const submitCodeResponseSchema = z.union([
  z.object({ ok: z.literal(true), outcome: z.literal('valid'), task: driverTaskSchema }).strict(),
  z
    .object({
      ok: z.literal(false),
      outcome: z.enum(VERIFY_FAILURE_OUTCOMES),
      attemptsRemaining: z.number().int().nonnegative().nullable(),
      lockedUntil: z.string().datetime().nullable(),
    })
    .strict(),
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const notFound = () => new AppError('NOT_FOUND', 404, 'Resource not found');
const serviceUnavailable = () =>
  new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', { retryAfter: 5 });

/** `delivery` driver surface. C4..C8 are live. */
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
  app.get(
    '/today',
    // C5 carries the stops' shop phone and address, so the group hook sets `cache-control: no-store`.
    { schema: { operationId: 'C5', response: { 200: todayResponseSchema } } },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant?.driverId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      if (!app.appDb) {
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }
      const today = await getDriverToday(app.appDb, tenant);
      request.log.info(
        { operationId: 'C5', sub: request.subject?.sub, outcome: 'ok', stops: today.stops.length },
        'driver_today',
      );
      return today;
    },
  );
  app.get(
    '/deliveries',
    // C6 carries the stops' shop phone and address, so the group hook sets `cache-control: no-store`.
    { schema: { operationId: 'C6', response: { 200: z.array(driverStopSchema) } } },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant?.driverId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      if (!app.appDb) {
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }
      const parsed = historyQuery.safeParse(request.query ?? {});
      if (!parsed.success) {
        throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
      }
      const stops = await listDriverDeliveries(app.appDb, tenant, parsed.data.status ?? 'all');
      request.log.info(
        { operationId: 'C6', sub: request.subject?.sub, outcome: 'ok', stops: stops.length },
        'driver_history',
      );
      return stops;
    },
  );
  app.get<{ Params: { id: string } }>(
    '/deliveries/:id',
    // C7 carries the shop phone/address and the order instructions, so the group hook is no-store.
    { schema: { operationId: 'C7', response: { 200: driverTaskSchema } } },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant?.driverId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      if (!app.appDb) throw serviceUnavailable();
      // RLS already hides a foreign assignment; an unparseable id is the same 404.
      const task = UUID.test(request.params.id)
        ? await getDriverTask(app.appDb, tenant, request.params.id)
        : undefined;
      if (!task) {
        request.log.info(
          { operationId: 'C7', sub: request.subject?.sub, outcome: 'not_found' },
          'driver_task',
        );
        throw notFound();
      }
      request.log.info(
        { operationId: 'C7', sub: request.subject?.sub, outcome: 'ok' },
        'driver_task',
      );
      return task;
    },
  );
  app.post<{ Params: { id: string } }>(
    '/deliveries/:id/verification',
    { schema: { operationId: 'C8', response: { 200: submitCodeResponseSchema } } },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant?.driverId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      if (!app.appDb) throw serviceUnavailable();
      const key = readIdempotencyKey(request.headers['idempotency-key']);
      const parsed = verificationBody.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
      }
      const result = await submitDeliveryCode({
        pool: app.appDb,
        tenant,
        idempotency: app.deliveryIdempotency ?? new PgIdempotencyStore(app.appDb),
        deliveryId: request.params.id,
        code: parsed.data.code,
        key,
      });
      request.log.info(
        { operationId: 'C8', sub: request.subject?.sub, outcome: result.outcome },
        'driver_verification',
      );
      return result;
    },
  );
};
