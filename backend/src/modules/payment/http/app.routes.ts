import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { AppError } from '../../../platform/http/errors.js';
import { readIdempotencyKey } from '../../../platform/http/idempotencyKey.js';
import { getMyPayment } from '../application/getPayment.js';
import { startPayment } from '../application/startPayment.js';

/** A34: the frozen contract's `Payment`, plus the stored `createdAt` the PWA's history lines read. */
const paymentViewSchema = z
  .object({
    id: z.uuid(),
    kind: z.enum(['order', 'wallet_topup', 'subscription']),
    amount: z.number().int().nonnegative(),
    status: z.enum(['pending', 'pending_verification', 'success', 'failed', 'expired']),
    createdAt: z.string(),
  })
  .strict();

/** A36: the redirect the PWA navigates the shop to. */
const paymentStartSchema = z
  .object({
    paymentId: z.uuid(),
    redirectUrl: z.string(),
    amount: z.number().int().nonnegative(),
    status: z.literal('pending'),
    authority: z.string(),
    attempts: z.number().int().min(1).max(3),
  })
  .strict();

/**
 * Payment app surface: A34 (read one payment) and A36 (the gateway redirect). A35 (the demo PSP
 * verdict) stays PENDING — unmounted in every boot — because S3's provider callback is where a real
 * PSP settles a payment; the group catch-all still answers A35 with the byte-identical 404.
 *
 * A34 is read-only and RLS-scoped: a foreign, unknown or malformed id is the same 404, so the route
 * never becomes an existence oracle.
 */
export const appRoutes: FastifyPluginAsync = async (app) => {
  app.get(
    '/payments/:id',
    { schema: { operationId: 'A34', response: { 200: paymentViewSchema } } },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant?.shopkeeperId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const pool = app.appDb;
      if (!pool) {
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }
      const { id } = request.params as { id: string };
      const payment = await getMyPayment(pool, tenant, id);
      if (!payment) {
        request.log.info(
          { operationId: 'A34', sub: request.subject?.sub, outcome: 'not_found' },
          'app_payment_read',
        );
        throw new AppError('NOT_FOUND', 404, 'Resource not found');
      }
      request.log.info(
        {
          operationId: 'A34',
          sub: request.subject?.sub,
          outcome: 'ok',
          paymentId: payment.id,
          status: payment.status,
        },
        'app_payment_read',
      );
      return payment;
    },
  );

  app.post(
    '/payments/:id/start',
    { schema: { operationId: 'A36', response: { 200: paymentStartSchema } } },
    async (request) => {
      // The header is the frozen contract's `IdempotencyKey` (mandatory, 16..128). The stored
      // authority, not the header, is what makes a retry safe: a pending intent re-uses it.
      readIdempotencyKey(request.headers['idempotency-key']);
      const tenant = request.tenant;
      if (!tenant?.shopkeeperId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const pool = app.appDb;
      if (!pool) {
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }
      const { id } = request.params as { id: string };
      const started = await startPayment(pool, tenant, id);
      if (!started) {
        request.log.info(
          { operationId: 'A36', sub: request.subject?.sub, outcome: 'not_found' },
          'app_payment_start',
        );
        throw new AppError('NOT_FOUND', 404, 'Resource not found');
      }
      request.log.info(
        {
          operationId: 'A36',
          sub: request.subject?.sub,
          outcome: 'ok',
          paymentId: started.paymentId,
          attempts: started.attempts,
        },
        'app_payment_start',
      );
      return started;
    },
  );
};
