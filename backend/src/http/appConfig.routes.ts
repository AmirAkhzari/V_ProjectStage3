import type { FastifyPluginAsync } from 'fastify';
import { createMembershipApi } from '../modules/membership/api.js';
import { AppError } from '../platform/http/errors.js';
import {
  APP_CONFIG_STATIC_DEFAULTS,
  appConfigResponseSchema,
  type AppConfigResponse,
} from '../platform/settings/appConfig.js';

/**
 * Composite route for A6 (`GET /v1/app/config`).
 * Composes platform settings constants with caller-scoped entitlement from `membership/api.ts`.
 * Option A (no migration): static server constants and empty catalog/marketing lists.
 */
export const appConfigRoutes: FastifyPluginAsync = async (app) => {
  const membership = createMembershipApi();

  app.get(
    '/config',
    { schema: { operationId: 'A6', response: { 200: appConfigResponseSchema } } },
    async (request): Promise<AppConfigResponse> => {
      const tenant = request.tenant;
      if (!tenant?.shopkeeperId) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const pool = app.appDb;
      if (!pool) {
        request.log.warn(
          { operationId: 'A6', sub: request.subject?.sub, outcome: 'unavailable' },
          'app_config',
        );
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }

      let entitlement;
      try {
        entitlement = await membership.getEntitlement(pool, tenant);
      } catch (error) {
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
            operationId: 'A6',
            sub: request.subject?.sub,
            outcome: 'unavailable',
            errName,
            ...(pgCode ? { pgCode } : {}),
          },
          'app_config',
        );
        if (error instanceof AppError && error.statusCode === 503) {
          throw error;
        }
        throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
          retryAfter: 5,
        });
      }

      if (!entitlement) {
        request.log.info(
          { operationId: 'A6', sub: request.subject?.sub, outcome: 'not_found' },
          'app_config',
        );
        throw new AppError('NOT_FOUND', 404, 'Resource not found');
      }

      request.log.info(
        {
          operationId: 'A6',
          sub: request.subject?.sub,
          outcome: 'ok',
          plan: entitlement.plan,
        },
        'app_config',
      );

      return {
        minOrder: APP_CONFIG_STATIC_DEFAULTS.minOrder,
        walletMin: APP_CONFIG_STATIC_DEFAULTS.walletMin,
        walletMax: APP_CONFIG_STATIC_DEFAULTS.walletMax,
        proMonthlyPrice: membership.monthlyPrice,
        cities: [...APP_CONFIG_STATIC_DEFAULTS.cities],
        categories: [...APP_CONFIG_STATIC_DEFAULTS.categories],
        banners: [...APP_CONFIG_STATIC_DEFAULTS.banners],
        plan: entitlement.plan,
        primaryDistributorId: entitlement.primaryDistributorId,
        subscriptionExpiresAt: entitlement.subscriptionExpiresAt,
      };
    },
  );
};
