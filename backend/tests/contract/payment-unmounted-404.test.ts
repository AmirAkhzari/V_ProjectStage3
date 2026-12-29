import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { productionApiConfig, testConfig } from '../helpers/config.js';
import { comparableHeaders } from '../helpers/comparableHeaders.js';

const PROD_UNMOUNTED = [
  { operationId: 'A15', method: 'POST', url: '/v1/app/me/subscription/checkout' },
  { operationId: 'A35', method: 'POST', url: '/v1/app/payments/:id/mock-complete' },
] as const;

const PROBES = [
  { method: 'POST', url: '/v1/app/me/subscription/checkout' },
  { method: 'POST', url: '/v1/app/payments/00000000-0000-4000-8000-000000000001/mock-complete' },
] as const;

describe('payment surface containment', () => {
  it('production: A15 and A35 remain unmounted and answer like an unknown group path', async () => {
    const app: App = await buildApp({ config: productionApiConfig(), healthChecks: [] });
    try {
      expect(app.hasRoute({ method: 'GET', url: '/v1/app/payments/:id' })).toBe(true);
      for (const route of PROD_UNMOUNTED) {
        expect(app.hasRoute({ method: route.method, url: route.url }), route.operationId).toBe(
          false,
        );
      }
      const headers = { 'x-request-id': 'unmounted-production' };
      for (const probe of PROBES) {
        const missing = await app.inject({
          method: probe.method,
          url: '/v1/app/no-such-route',
          headers,
        });
        const response = await app.inject({ method: probe.method, url: probe.url, headers });
        expect(response.statusCode).toBe(missing.statusCode);
        expect(response.statusCode).toBe(401);
        expect(response.body).toBe(missing.body);
        expect(comparableHeaders(response.headers)).toEqual(comparableHeaders(missing.headers));
      }
    } finally {
      await app.close();
    }
  });

  it('staging/dev demo: A35 mock-complete is mounted while A15 remains unmounted', async () => {
    const app: App = await buildApp({
      config: testConfig({ NODE_ENV: 'development', DEMO_LOGIN_ENABLED: 'true' }),
      healthChecks: [],
    });
    try {
      expect(app.hasRoute({ method: 'GET', url: '/v1/app/payments/:id' })).toBe(true);
      expect(app.hasRoute({ method: 'POST', url: '/v1/app/payments/:id/mock-complete' })).toBe(
        true,
      );
      expect(app.hasRoute({ method: 'POST', url: '/v1/app/me/subscription/checkout' })).toBe(false);
    } finally {
      await app.close();
    }
  });
});
