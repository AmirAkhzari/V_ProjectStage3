import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '../../../platform/http/errors.js';
import { getMyOrders, type GetMyOrdersResult } from '../application/getMyOrders.js';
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

      const probe = app.nodeEnv !== 'production' ? app.appOrderTxProbe : undefined;
      let result: GetMyOrdersResult;
      try {
        result = await getMyOrders(pool, tenant, probe);
      } catch (error) {
        if (error instanceof AppError && error.statusCode !== 503) {
          const outcome = error.statusCode === 404 ? 'not_found' : 'error';
          request.log.info(
            { operationId: 'A31', sub, outcome, count: 0 },
            'A31 orders read rejected',
          );
          throw error;
        }
        const rawCode =
          typeof error === 'object' && error !== null && 'code' in error
            ? (error as { code?: unknown }).code
            : undefined;
        const pgCode =
          !(error instanceof AppError) && typeof rawCode === 'string' ? rawCode : undefined;
        const errName = error instanceof Error ? error.name : 'UnknownError';
        const errLog = {
          operationId: 'A31',
          sub,
          outcome: 'unavailable',
          count: 0,
          errName,
          ...(pgCode ? { pgCode } : {}),
        };
        request.log.warn(errLog, 'A31 orders read unavailable');
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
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
};
