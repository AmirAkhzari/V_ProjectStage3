import type { FastifyPluginAsync } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { AppError } from '../../../platform/http/errors.js';
import { createMembershipApi } from '../../membership/api.js';
import {
  getAppCatalog,
  readCatalogDistributorId,
  type AppCatalogResponse,
} from '../application/getAppCatalog.js';

export const appCatalogProductSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    size: z.string(),
    img: z.string(),
    brand: z.string(),
    sku: z.string(),
    price: z.number().int().positive(),
    original: z.number().int().positive().optional(),
    disc: z.number().int().min(0).max(100).optional(),
    category: z.string(),
    subCategory: z.string(),
    unitsPerCarton: z.number().int().min(1),
    minOrderQty: z.number().int().min(1),
    available: z.boolean(),
  })
  .strict();

export const appCatalogResponseSchema = z
  .object({
    products: z.array(appCatalogProductSchema),
    categories: z.array(z.string()),
  })
  .strict();

const membershipApi = createMembershipApi();

export const appRoutes: FastifyPluginAsync = async (app) => {
  const typed = app.withTypeProvider<ZodTypeProvider>();

  typed.get<{ Params: { id: string } }>(
    '/distributors/:id/catalog',
    {
      schema: {
        operationId: 'A19',
        response: { 200: appCatalogResponseSchema },
      },
    },
    async (request, reply) => {
      const tenant = request.tenant;
      if (!tenant) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }

      const sub = request.subject?.sub;
      const distributorId = readCatalogDistributorId(request.params.id);
      const pool = app.appDb;
      if (!pool) {
        request.log.warn(
          { operationId: 'A19', sub, outcome: 'unavailable', distributorId, count: 0 },
          'A19 catalog read unavailable: appDb missing',
        );
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }

      if (distributorId === null) {
        request.log.info(
          { operationId: 'A19', sub, outcome: 'not_found', distributorId: null, count: 0 },
          'A19 catalog read rejected: non-uuid distributor id',
        );
        throw new AppError('NOT_FOUND', 404, 'Resource not found');
      }

      let catalog: AppCatalogResponse;
      try {
        catalog = await getAppCatalog(pool, membershipApi, tenant, distributorId);
      } catch (error) {
        if (error instanceof AppError && error.statusCode !== 503) {
          const outcome =
            error.statusCode === 404
              ? 'not_found'
              : error.statusCode === 403
                ? 'forbidden'
                : 'error';
          request.log.info(
            { operationId: 'A19', sub, outcome, distributorId, count: 0 },
            'A19 catalog read rejected',
          );
          throw error;
        }
        const pgCode =
          !(error instanceof AppError) &&
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          typeof (error as { code?: unknown }).code === 'string'
            ? (error as { code: string }).code
            : undefined;
        const errName = error instanceof Error ? error.name : 'UnknownError';
        request.log.warn(
          {
            operationId: 'A19',
            sub,
            outcome: 'unavailable',
            distributorId,
            count: 0,
            errName,
            ...(pgCode ? { pgCode } : {}),
          },
          'A19 catalog read unavailable',
        );
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }

      request.log.info(
        { operationId: 'A19', sub, outcome: 'ok', distributorId, count: catalog.products.length },
        'A19 catalog read',
      );
      return reply.code(200).send(catalog);
    },
  );
};
