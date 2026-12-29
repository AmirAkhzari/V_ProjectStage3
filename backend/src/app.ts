import type { IncomingMessage, ServerResponse } from 'node:http';
import Fastify, { type FastifyPluginAsync } from 'fastify';
import swagger from '@fastify/swagger';
import type { DestinationStream } from 'pino';
import type pg from 'pg';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import { adminGroup, adminGroupSpec } from './http/admin.group.js';
import { appGroup, appGroupSpec } from './http/app.group.js';
import { driverGroup, driverGroupSpec } from './http/driver.group.js';
import { buildRouteRegistry } from './http/routeRegistry.js';
import { systemRoutes } from './http/system.routes.js';
import { allModules } from './modules/register.js';
import { denyAllVerifier, type AccessTokenVerifier } from './platform/auth/jwt.js';
import {
  failClosedSessionAuthority,
  type SessionAuthority,
} from './platform/auth/sessionAuthority.js';
import { AppError } from './platform/http/errors.js';
import {
  installRouteRegistryHook,
  type OnRoutePayload,
  type RouteRegistryRow,
} from './platform/http/routeRegistry.js';
import type { DriverAuthRuntime } from './modules/identity/application/driverAuth.js';
import type { OtpAuthRuntime } from './modules/identity/application/otpAuth.js';
import type { Config } from './platform/config.js';
import type { IdempotencyStore } from './platform/http/idempotency.js';
import { InProcessEventBus } from './platform/events/bus.js';
import { InMemoryInboxStore } from './platform/events/inbox.js';
import type { HealthCheck } from './platform/health.js';
import { registerErrorHandling } from './platform/http/errors.js';
import { parseCorsOrigins, registerCors } from './platform/http/cors.js';
import { generateRequestId, registerRequestContext } from './platform/http/requestContext.js';
import { demoLoginEnabled } from './platform/auth/demoLogin.js';
import { demoRateFromConfig } from './modules/identity/application/demoRate.js';
import { pinoOptions } from './platform/logger.js';

declare module 'fastify' {
  interface FastifyInstance {
    nodeEnv: Config['NODE_ENV'];
    demoLogin: boolean;
    demoRate?: { perIpHour: number; globalDay: number };
    driverAuth?: DriverAuthRuntime;
    otpAuth?: OtpAuthRuntime;
    appDb?: pg.Pool;
    deliveryIdempotency?: IdempotencyStore;
  }
}

export interface BuildAppOptions {
  config: Config;
  healthChecks: readonly HealthCheck[];
  verifier?: AccessTokenVerifier;
  sessionAuthority?: SessionAuthority;
  assertIssuance?: () => Promise<void>;
  driverAuth?: DriverAuthRuntime;
  otpAuth?: OtpAuthRuntime;
  /** App-role pool for tenant-scoped reads (RLS). Absent means those routes 503. */
  appDb?: pg.Pool;
  /** Test seam for C8; production builds a `PgIdempotencyStore` over `appDb`. */
  deliveryIdempotency?: IdempotencyStore;
  /** Test capture. Production uses Fastify's default destination. */
  logDestination?: DestinationStream;
  /** Test-only plugin mounted inside `/v1/admin` before the catch-all. */
  adminTestRoutes?: FastifyPluginAsync;
  /** Test-only plugin mounted inside `/v1/driver` before the catch-all (C11-shaped probe). */
  driverTestRoutes?: FastifyPluginAsync;
  /** Test-only registry rows for probe routes. Production never passes any. */
  testRegistryRows?: readonly RouteRegistryRow[];
  /** Test-only route capture for the contract coverage check. */
  onRoute?: (route: OnRoutePayload) => void;
}

export async function buildApp(options: BuildAppOptions) {
  // Test-only surface must never reach a production build (P6-8 cheap low).
  if (options.config.NODE_ENV === 'production') {
    const leaked = (
      ['adminTestRoutes', 'driverTestRoutes', 'testRegistryRows', 'onRoute'] as const
    ).filter((key) => options[key] !== undefined);
    if (leaked.length > 0) {
      throw new Error(`buildApp refused test-only options in production: ${leaked.join(', ')}`);
    }
  }
  const hops = options.config.TRUST_PROXY_HOPS;
  const app = Fastify({
    logger: options.logDestination
      ? { ...pinoOptions(options.config), stream: options.logDestination }
      : pinoOptions(options.config),
    genReqId: generateRequestId,
    // Do not let Fastify copy x-request-id before validation (AppSec L-3).
    requestIdHeader: false,
    // API port is reachable only through the LB; trust only TRUST_PROXY_HOPS hops.
    trustProxy: hops > 0 ? (_address: string, hop: number) => hop < hops : false,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  registerRequestContext(app);
  registerErrorHandling(app);
  registerCors(app, parseCorsOrigins(options.config.CORS_ALLOWED_ORIGINS));
  app.decorate('nodeEnv', options.config.NODE_ENV);
  app.decorate(
    'demoLogin',
    demoLoginEnabled(
      options.config.NODE_ENV,
      options.config.DEPLOY_ENV,
      options.config.DEMO_LOGIN_ENABLED,
    ),
  );
  const demoRate = demoRateFromConfig(options.config);
  if (demoRate) app.decorate('demoRate', demoRate);
  if (options.driverAuth) app.decorate('driverAuth', options.driverAuth);
  if (options.otpAuth) app.decorate('otpAuth', options.otpAuth);
  if (options.appDb) app.decorate('appDb', options.appDb);
  if (options.deliveryIdempotency) app.decorate('deliveryIdempotency', options.deliveryIdempotency);

  const routeRegistry = buildRouteRegistry(options.testRegistryRows ?? []);

  if (options.config.OPENAPI_DOCS_ENABLED) {
    await app.register(swagger, {
      openapi: {
        openapi: '3.1.0',
        info: {
          title: 'V-Project API (code skeleton)',
          version: '0.0.0-foundation',
          description:
            'Generated from currently registered Fastify routes. The frozen contract is backend/openapi/openapi-v1.0.0.yaml and must not be overwritten.',
        },
      },
      transform: jsonSchemaTransform,
    });
  }

  // Installed after the docs plugin has loaded: documentation routes are not contract routes.
  installRouteRegistryHook(app, routeRegistry);
  if (options.onRoute) {
    app.addHook('onRoute', (route) => options.onRoute?.(route as unknown as OnRoutePayload));
  }

  await app.register(systemRoutes, {
    healthChecks: options.healthChecks,
    healthCheckTimeoutMs: options.config.HEALTH_CHECK_TIMEOUT_MS,
    readyRetryAfterSeconds: options.config.READY_RETRY_AFTER_SECONDS,
  });

  const verifier = options.verifier ?? denyAllVerifier;
  if (verifier !== denyAllVerifier && options.sessionAuthority === undefined) {
    throw new Error('sessionAuthority is required unless the verifier is denyAllVerifier');
  }
  const assertIssuance =
    options.assertIssuance ??
    (async () => {
      throw new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', {
        retryAfter: 5,
      });
    });
  const groupOpts = {
    modules: allModules,
    verifier,
    sessionAuthority: options.sessionAuthority ?? failClosedSessionAuthority,
    assertIssuance,
    registry: routeRegistry,
  };
  await app.register(appGroup, { prefix: appGroupSpec.prefix, ...groupOpts });
  await app.register(adminGroup, {
    prefix: adminGroupSpec.prefix,
    ...groupOpts,
    ...(options.adminTestRoutes ? { extraRoutes: options.adminTestRoutes } : {}),
  });
  await app.register(driverGroup, {
    prefix: driverGroupSpec.prefix,
    ...groupOpts,
    ...(options.driverTestRoutes ? { extraRoutes: options.driverTestRoutes } : {}),
  });

  const bus = new InProcessEventBus(new InMemoryInboxStore());
  for (const mod of allModules) {
    await mod.register?.({ bus });
  }

  return app;
}

export type App = Awaited<ReturnType<typeof buildApp>>;

let serverlessAppPromise: Promise<App> | null = null;

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!serverlessAppPromise) {
    const { createRuntimeApp } = await import('./main.js');
    serverlessAppPromise = createRuntimeApp()
      .then(async (app) => {
        await app.ready();
        return app;
      })
      .catch((error) => {
        serverlessAppPromise = null;
        throw error;
      });
  }
  const app = await serverlessAppPromise;
  app.server.emit('request', req, res);
}
