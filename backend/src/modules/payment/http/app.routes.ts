import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '../../../platform/http/errors.js';
import { getMyWallet, WALLET_LEDGER_KINDS } from '../application/getMyWallet.js';
import { getMyPayment } from '../application/getPayment.js';
import {
  completeMockPayment,
  parseMockCompleteBody,
} from '../application/completeMockPayment.js';

export const appWalletTransactionSchema = z
  .object({
    id: z.string().uuid(),
    amount: z.number().int(),
    kind: z.enum(WALLET_LEDGER_KINDS),
    status: z.literal('success'),
    note: z.string().nullable(),
    paymentId: z.string().uuid().nullable(),
    orderId: z.string().uuid().nullable(),
    createdAt: z.string(),
  })
  .strict();

export const appWalletResponseSchema = z
  .object({
    balance: z.number().int().min(0),
    transactions: z.array(appWalletTransactionSchema),
  })
  .strict();

function handleWalletDbError(
  request: FastifyRequest,
  sub: string | undefined,
  error: unknown,
): never {
  if (error instanceof AppError && error.statusCode !== 503) {
    const outcome = error.statusCode === 404 ? 'not_found' : 'error';
    request.log.info({ operationId: 'A37', sub, outcome }, 'A37 wallet read rejected');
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
    { operationId: 'A37', sub, outcome: 'unavailable', errName, ...(pgCode ? { pgCode } : {}) },
    'A37 wallet read unavailable',
  );
  throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
    retryAfter: 5,
  });
}

/**
 * Payment app surface.
 *
 * A15, A34 and A35 remain unmounted in every boot (FIX-PR1 containment until payments re-entry).
 * A37 (`GET /v1/app/me/wallet`) reads only the shopkeeper-scoped wallet projection (migration 0034).
 */
export const appRoutes: FastifyPluginAsync = async (app) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get(
    '/me/wallet',
    {
      schema: {
        operationId: 'A37',
        response: { 200: appWalletResponseSchema },
      },
    },
    async (request) => {
      const tenant = request.tenant;
      if (!tenant?.shopkeeperId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const sub = request.subject?.sub;
      const pool = app.appDb;
      if (!pool) {
        request.log.warn(
          { operationId: 'A37', sub, outcome: 'unavailable' },
          'A37 wallet read unavailable: appDb missing',
        );
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }

      try {
        const wallet = await getMyWallet(pool, tenant);
        request.log.info(
          { operationId: 'A37', sub, outcome: 'ok', count: wallet.transactions.length },
          'A37 wallet read completed',
        );
        return wallet;
      } catch (error) {
        handleWalletDbError(request, sub, error);
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    '/payments/:id',
    { schema: { operationId: 'A34' } },
    async (request) => {
      if (!request.tenant?.shopkeeperId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      if (!app.appDb) {
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }
      const found = await getMyPayment(app.appDb, request.tenant, request.params.id);
      if (!found) throw new AppError('NOT_FOUND', 404, 'Resource not found');
      return found;
    },
  );

  if (app.demoLogin) {
    app.post<{ Params: { id: string } }>(
      '/payments/:id/mock-complete',
      { schema: { operationId: 'A35' } },
      async (request) => {
        if (!request.tenant?.shopkeeperId) {
          throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
        }
        const outcome = parseMockCompleteBody(request.body);
        if (!app.appDb) {
          throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
            retryAfter: 5,
          });
        }
        return completeMockPayment(app.appDb, request.tenant, request.params.id, outcome);
      },
    );
  }
};
