import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { requirePermission } from '../../../platform/auth/guards.js';
import { withTenant } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import { getIdentityDriver, resetDriverPassword } from '../application/adminDrivers.js';
import {
  assertEmptyLogoutBody,
  logoutBySid,
  presentedRefreshToken,
  refreshCallContext,
  refreshStaff,
  refreshUnauthenticated,
} from '../application/refreshAuth.js';
import { guardDemoLoginRate } from '../application/demoRate.js';
import { unavailable, unlockDriver } from '../application/unlockDriver.js';
import { otpRoutePlugin } from './otp.routes.js';

const resetPasswordBody = z
  .object({
    password: z.string().min(1).max(128),
  })
  .strict();

const resetPasswordResponse = z
  .object({
    passwordUpdatedAt: z.string().datetime(),
  })
  .strict();

/** B5 is omitted unless demo login is enabled. ScopeDistributor is not read. */
export const adminRoutes: FastifyPluginAsync = async (app) => {
  await app.register(otpRoutePlugin('staff', { send: 'B1', verify: 'B2' }));
  app.post('/auth/refresh', { schema: { operationId: 'B3' } }, async (request) => {
    if (!app.otpAuth) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    }
    const token = presentedRefreshToken(request.body);
    if (!token) throw refreshUnauthenticated();
    return refreshStaff(
      app.otpAuth,
      token,
      refreshCallContext(request.ip, request.headers['user-agent'], app.demoLogin),
    );
  });
  app.post<{ Params: { id: string } }>(
    '/drivers/:id/password',
    {
      config: { sensitive: true },
      schema: {
        operationId: 'B65',
        body: resetPasswordBody,
        response: { 200: resetPasswordResponse },
      },
    },
    async (request) => {
      requirePermission(request, 'drivers.manage');
      const tenant = request.tenant;
      if (!tenant || !request.subject) {
        throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
      }
      const runtime = app.driverAuth;
      if (!runtime) throw unavailable();
      const body = request.body as z.infer<typeof resetPasswordBody>;
      let distributorName: string | undefined;
      if (app.appDb) {
        const driver = await getIdentityDriver(runtime.identityPool, tenant, request.params.id);
        if (driver) {
          const found = await withTenant(app.appDb, tenant, ({ client }) =>
            client.query<{ name: string }>('SELECT name FROM tenancy.distributors WHERE id = $1', [
              driver.distributorId,
            ]),
          );
          distributorName = found.rows[0]?.name;
        }
      }
      const result = await resetDriverPassword(
        {
          identityPool: runtime.identityPool,
          hasher: runtime.hasher,
          authority: runtime.authority,
          log: runtime.log,
          ...(runtime.breachedPassword ? { breachedPassword: runtime.breachedPassword } : {}),
        },
        tenant,
        {
          driverId: request.params.id,
          password: body.password,
          ...(distributorName ? { distributorName } : {}),
          staffId: request.subject.sub,
          staffRole: request.staffRole ?? 'staff',
          ip: request.ip,
        },
      );
      request.log.info(
        { operationId: 'B65', sub: request.subject.sub, outcome: 'ok' },
        'admin_driver_password_reset',
      );
      return result;
    },
  );
  app.post<{ Params: { id: string } }>(
    '/drivers/:id/unlock',
    { schema: { operationId: 'B83' } },
    async (request) => {
      if (!app.otpAuth || !request.subject) throw unavailable();
      const tenant = request.tenant;
      // Super_admin must scope; isPlatform never looks up a driver.
      if (!tenant || tenant.isPlatform === true || !tenant.distributorId) {
        throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
      }
      return unlockDriver(
        { identityPool: app.otpAuth.identityPool, redis: app.otpAuth.redis, log: app.otpAuth.log },
        {
          driverId: request.params.id,
          staffId: request.subject.sub,
          staffRole: request.staffRole ?? 'staff',
          distributorId: tenant.distributorId,
          body: request.body,
          idempotencyKeyHeader: request.headers['idempotency-key'],
          ip: request.ip,
          userAgent: request.headers['user-agent'],
        },
      );
    },
  );
  app.post('/auth/logout', { schema: { operationId: 'B4' } }, async (request) => {
    assertEmptyLogoutBody(request.body);
    if (!app.otpAuth) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    }
    const sid = request.subject?.sid;
    if (!sid) throw refreshUnauthenticated();
    return logoutBySid(
      app.otpAuth,
      sid,
      'staff',
      refreshCallContext(request.ip, request.headers['user-agent'], app.demoLogin),
    );
  });
  if (!app.demoLogin) return;
  const { assertEmptyDemoBody, loginDemoStaff } = await import('../application/demoAuth.js');
  app.post('/auth/demo', { schema: { operationId: 'B5' } }, async (request) => {
    assertEmptyDemoBody(request.body);
    await guardDemoLoginRate(app.otpAuth?.redis, request.ip, app.demoRate);
    if (!app.otpAuth) {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    }
    return loginDemoStaff(app.otpAuth, request.ip);
  });
};
