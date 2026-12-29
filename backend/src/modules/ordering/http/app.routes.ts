import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '../../../platform/http/errors.js';
import { getMyOrder, readOrderId } from '../application/getMyOrder.js';
import { getMyOrders, type AppOrder, type GetMyOrdersResult } from '../application/getMyOrders.js';
import {
  parseCheckoutBody,
  parseQuoteBody,
  quoteCheckout,
  submitCheckout,
} from '../application/checkout.js';
import { createMembershipApi } from '../../membership/api.js';
import { readIdempotencyKey } from '../../../platform/http/idempotency.js';
import { CLIENT_ORDER_STATUSES, ORDER_STATUSES } from '../domain/orderStatus.js';

export const appOrderItemSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    price: z.number().int().min(0),
    img: z.string(),
    unitsPerCarton: z.number().int().min(1),
    qty: z.number().int().min(1),
  })
  .strict();

export const appOrderSchema = z
  .object({
    id: z.string().uuid(),
    number: z.string(),
    status: z.enum(ORDER_STATUSES),
    clientStatus: z.enum(CLIENT_ORDER_STATUSES),
    createdAt: z.string(),
    deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    deliverySlot: z.string(),
    subtotal: z.number().int().min(0),
    discount: z.number().int().min(0),
    deliveryFee: z.number().int().min(0),
    total: z.number().int().min(0),
    distributorId: z.string().uuid(),
    distributorName: z.string(),
    addressLabel: z.string(),
    items: z.array(appOrderItemSchema),
  })
  .strict();

export const appOrdersResponseSchema = z.array(appOrderSchema);

function handleOrdersDbError(
  request: FastifyRequest,
  operationId: 'A31' | 'A32',
  sub: string | undefined,
  error: unknown,
  extra: Record<string, unknown>,
): never {
  const noun = operationId === 'A31' ? 'orders' : 'order';
  if (error instanceof AppError && error.statusCode !== 503) {
    const outcome = error.statusCode === 404 ? 'not_found' : 'error';
    request.log.info(
      { operationId, sub, outcome, ...extra },
      `${operationId} ${noun} read rejected`,
    );
    throw error;
  }
  const src = error instanceof AppError ? (error as Error).cause : error;
  const rawCode =
    typeof src === 'object' && src !== null && 'code' in src
      ? (src as { code?: unknown }).code
      : undefined;
  const pgCode = typeof rawCode === 'string' ? rawCode : undefined;
  const errName = error instanceof Error ? error.name : 'UnknownError';
  request.log.warn(
    { operationId, sub, outcome: 'unavailable', ...extra, errName, ...(pgCode ? { pgCode } : {}) },
    `${operationId} ${noun} read unavailable`,
  );
  throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
    retryAfter: 5,
  });
}

const membershipApi = createMembershipApi();

export const appRoutes: FastifyPluginAsync = async (app) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/me/orders',
    {
      schema: {
        operationId: 'A31',
        response: { 200: appOrdersResponseSchema },
      },
    },
    async (request, reply) => {
      const tenant = request.tenant;
      if (!tenant?.shopkeeperId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }

      const sub = request.subject?.sub;
      const pool = app.appDb;
      if (!pool) {
        request.log.warn(
          { operationId: 'A31', sub, outcome: 'unavailable', count: 0 },
          'A31 orders read unavailable: appDb missing',
        );
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }

      let result: GetMyOrdersResult;
      try {
        result = await getMyOrders(pool, tenant);
      } catch (error) {
        handleOrdersDbError(request, 'A31', sub, error, { count: 0 });
      }

      const okLog = {
        operationId: 'A31',
        sub,
        outcome: 'ok',
        count: result.orders.length,
        ...(result.truncated ? { truncated: true } : {}),
      };
      request.log.info(okLog, 'A31 orders read');
      return reply.code(200).send(result.orders);
    },
  );

  typed.get<{ Params: { id: string } }>(
    '/me/orders/:id',
    {
      schema: {
        operationId: 'A32',
        response: { 200: appOrderSchema },
      },
    },
    async (request, reply) => {
      const tenant = request.tenant;
      if (!tenant?.shopkeeperId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }

      const sub = request.subject?.sub;
      const orderId = readOrderId(request.params.id);
      if (orderId === null) {
        request.log.info(
          { operationId: 'A32', sub, outcome: 'not_found', orderId: null },
          'A32 order read rejected: non-uuid order id',
        );
        throw new AppError('NOT_FOUND', 404, 'Resource not found');
      }

      const pool = app.appDb;
      if (!pool) {
        request.log.warn(
          { operationId: 'A32', sub, outcome: 'unavailable', orderId },
          'A32 order read unavailable: appDb missing',
        );
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }

      let order: AppOrder;
      try {
        order = await getMyOrder(pool, tenant, orderId);
      } catch (error) {
        handleOrdersDbError(request, 'A32', sub, error, { orderId });
      }

      request.log.info({ operationId: 'A32', sub, outcome: 'ok', orderId }, 'A32 order read');
      return reply.code(200).send(order);
    },
  );

  app.post('/checkout/quote', { schema: { operationId: 'A29' } }, async (request) => {
    if (!request.tenant?.shopkeeperId) {
      throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    }
    const input = parseQuoteBody(request.body);
    if (!app.appDb) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    }
    return quoteCheckout(app.appDb, membershipApi, request.tenant, input);
  });

  app.post('/checkout', { schema: { operationId: 'A30' } }, async (request) => {
    // Real checkout is not ready: mock payment and reservation recovery require review.
    // Demo mode is restricted by demoLoginEnabled to non-production or staging.
    if (!app.demoLogin) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Checkout is not available', {
        retryAfter: 60,
      });
    }
    if (!request.tenant?.shopkeeperId) {
      throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
    }
    const key = readIdempotencyKey(request.headers['idempotency-key']);
    const input = parseCheckoutBody(request.body);
    if (!app.appDb) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    }
    return submitCheckout(app.appDb, membershipApi, request.tenant, input, key);
  });
};
