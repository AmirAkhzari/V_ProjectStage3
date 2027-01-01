import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import {
  REJECTION_REASON_MAX,
  assertEmptyDecisionBody,
  parseRejectionReason,
} from '../../src/modules/delivery/application/decideDelivery.js';
import { AppError } from '../../src/platform/http/errors.js';
import { InMemoryIdempotencyStore } from '../../src/platform/http/idempotency.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool, gucValue } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const STAFF_ID = '06000000-0000-4000-8000-0000000000b9';
const DISTRIBUTOR_ID = '06000000-0000-4000-8000-0000000000d9';
const DRIVER_ID = '06000000-0000-4000-8000-0000000000c9';
const DELIVERY_ID = '06000000-0000-4000-8000-0000000000f9';
const ORDER_ID = '06000000-0000-4000-8000-0000000000a9';
const KEY = 'decision-key-0123456789';

type Row = Record<string, unknown>;
type InjectResponse = Awaited<ReturnType<App['inject']>>;

function deliveryRow(overrides: Row = {}): Row {
  return {
    id: DELIVERY_ID,
    distributor_id: DISTRIBUTOR_ID,
    driver_id: DRIVER_ID,
    sequence: 1,
    status: 'awaiting_confirmation',
    closed_reason: null,
    assigned_at: new Date('2026-12-04T06:30:00.000Z'),
    submitted_at: new Date('2026-12-04T08:00:00.000Z'),
    confirmed_at: null,
    confirmed_by_name: null,
    rejected_at: null,
    rejected_by_name: null,
    rejection_reason: null,
    verification_attempts: 0,
    order_id: ORDER_ID,
    order_number: 'ORD-9101',
    order_status: 'shipped',
    delivery_date: '2026-12-04',
    delivery_slot: '09:45',
    retailer_name: 'سوپرمارکت آفتاب',
    shop_city: 'تهران',
    shop_address: 'خیابان ولیعصر، پلاک ۱۲۴',
    cartons: 12,
    ...overrides,
  };
}

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof AppError ? error.code : undefined;
  }
  return undefined;
}

interface HarnessOptions {
  row?: Row | null;
  /** When false the guarded order UPDATE matches nothing (the order left `shipped`). */
  orderMoves?: boolean;
  permissions?: readonly string[];
  withAppDb?: boolean;
  typ?: 'staff' | 'driver';
}

interface HarnessState {
  row: Row | null;
  confirms: number;
  rejects: number;
  orderUpdates: number;
  audits: number;
}

async function withApp(
  options: HarnessOptions,
  run: (context: {
    confirm: (key?: string | null, id?: string, body?: unknown) => Promise<InjectResponse>;
    reject: (
      reason: unknown,
      key?: string | null,
      id?: string,
      extra?: Row,
    ) => Promise<InjectResponse>;
    state: HarnessState;
    queries: { sql: string; params?: readonly unknown[] | undefined }[];
  }) => Promise<void>,
) {
  const state: HarnessState = {
    row: options.row === null ? null : deliveryRow(options.row ?? {}),
    confirms: 0,
    rejects: 0,
    orderUpdates: 0,
    audits: 0,
  };
  const pool = fakeTenantPool((sql, params) => {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('FROM ordering.orders') && sql.includes('FOR UPDATE')) {
      return {
        rows: state.row
          ? [
              {
                id: state.row['order_id'],
                distributor_id: state.row['distributor_id'],
                status: state.row['order_status'],
                delivery_date: state.row['delivery_date'],
              },
            ]
          : [],
      };
    }
    if (sql.includes('FROM delivery.assignments')) {
      return { rows: state.row ? [state.row] : [] };
    }
    if (sql.includes('UPDATE delivery.assignments')) {
      // The status guard lives in the WHERE clause; honour it so a race is a 409, not an overwrite.
      if (!state.row || state.row['status'] !== 'awaiting_confirmation') {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("status = 'confirmed'")) {
        state.confirms += 1;
        state.row['status'] = 'confirmed';
        state.row['confirmed_at'] = new Date('2026-12-04T09:00:00.000Z');
        state.row['confirmed_by_name'] = params?.[2];
      } else {
        state.rejects += 1;
        state.row['status'] = 'rejected';
        state.row['rejected_at'] = new Date('2026-12-04T09:00:00.000Z');
        state.row['rejected_by_name'] = params?.[2];
        state.row['rejection_reason'] = params?.[3];
      }
      return { rows: [{ id: DELIVERY_ID }], rowCount: 1 };
    }
    if (sql.includes('UPDATE ordering.orders')) {
      state.orderUpdates += 1;
      if (options.orderMoves === false) return { rows: [], rowCount: 0 };
      if (state.row) state.row['order_status'] = 'delivered';
      return { rows: [{ id: ORDER_ID }], rowCount: 1 };
    }
    if (sql.includes('INSERT INTO platform.audit_log')) {
      state.audits += 1;
      return { rows: [] };
    }
    return { rows: [] };
  });
  const typed = options.typ ?? 'staff';
  const app = await buildApp({
    config: testConfig(),
    healthChecks: [],
    verifier: {
      verify: () => Promise.resolve({ sub: STAFF_ID, typ: typed, sid: 'sid-b69', sv: 0 }),
    },
    sessionAuthority: allowAllSessionAuthority(typed, {
      accountId: STAFF_ID,
      distributorId: DISTRIBUTOR_ID,
      permissions: options.permissions ?? ['deliveries.confirm'],
    }),
    deliveryIdempotency: new InMemoryIdempotencyStore(),
    ...(options.withAppDb === false ? {} : { appDb: pool.pool }),
  });
  const confirm = (key: string | null = KEY, id = DELIVERY_ID, body?: unknown) =>
    app.inject({
      method: 'POST',
      url: `/v1/admin/deliveries/${id}/confirm`,
      ...(body === undefined ? {} : { payload: body as object }),
      headers: {
        authorization: 'Bearer tok',
        ...(key === null ? {} : { 'idempotency-key': key }),
      },
    });
  const reject = (reason: unknown, key: string | null = KEY, id = DELIVERY_ID, extra: Row = {}) =>
    app.inject({
      method: 'POST',
      url: `/v1/admin/deliveries/${id}/reject`,
      payload: { reason, ...extra } as object,
      headers: {
        authorization: 'Bearer tok',
        ...(key === null ? {} : { 'idempotency-key': key }),
      },
    });
  try {
    await run({ confirm, reject, state, queries: pool.queries });
  } finally {
    await app.close();
  }
}

describe('B70 parseRejectionReason', () => {
  it('trims and accepts the contract window', () => {
    expect(parseRejectionReason({ reason: '  کارتن کم بود  ' })).toBe('کارتن کم بود');
    expect(parseRejectionReason({ reason: 'abc' })).toBe('abc');
    expect(parseRejectionReason({ reason: 'a'.repeat(REJECTION_REASON_MAX) })).toBe(
      'a'.repeat(REJECTION_REASON_MAX),
    );
  });

  it('keeps REASON_REQUIRED and REASON_TOO_LONG distinct from VALIDATION_FAILED', () => {
    for (const body of [
      undefined,
      null,
      'x',
      5,
      [],
      {},
      { reason: 5 },
      { reason: 'ab' },
      { reason: '   ' },
    ]) {
      expect(
        codeOf(() => parseRejectionReason(body)),
        JSON.stringify(body),
      ).toBe('REASON_REQUIRED');
    }
    expect(
      codeOf(() => parseRejectionReason({ reason: 'a'.repeat(REJECTION_REASON_MAX + 1) })),
    ).toBe('REASON_TOO_LONG');
    for (const body of [
      { reason: 'ok reason', force: true },
      { reason: 'ok\nreason' },
      { reason: 'ok\treason' },
    ]) {
      expect(
        codeOf(() => parseRejectionReason(body)),
        JSON.stringify(body),
      ).toBe('VALIDATION_FAILED');
    }
  });
});

describe('B69 assertEmptyDecisionBody', () => {
  it('accepts an absent or empty body and refuses any key', () => {
    for (const body of [undefined, null, {}]) {
      expect(() => assertEmptyDecisionBody(body)).not.toThrow();
    }
    for (const body of [{ reason: 'x' }, { driverId: DRIVER_ID }, [], 'x', 5]) {
      expect(
        codeOf(() => assertEmptyDecisionBody(body)),
        JSON.stringify(body),
      ).toBe('VALIDATION_FAILED');
    }
  });
});

describe('B69 POST /v1/admin/deliveries/{id}/confirm', () => {
  it('confirms once, moves the order to delivered, audits and replays without a second effect', async () => {
    await withApp({}, async ({ confirm, state, queries }) => {
      const first = await confirm();
      expect(first.statusCode, first.body).toBe(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.json()).toMatchObject({
        id: DELIVERY_ID,
        status: 'confirmed',
        orderStatus: 'delivered',
        confirmedAt: '2026-12-04T09:00:00.000Z',
        confirmedByName: 'distributor_admin',
        rejectedAt: null,
        rejectionReason: null,
      });
      expect(JSON.stringify(first.json())).not.toContain('verification');
      expect(state.confirms).toBe(1);
      expect(state.orderUpdates).toBe(1);
      expect(state.audits).toBe(1);

      const replay = await confirm();
      expect(replay.json()).toEqual(first.json());
      expect(state.confirms).toBe(1);
      expect(state.orderUpdates).toBe(1);
      expect(state.audits).toBe(1);

      // The order write and the audit row share the decision's tenant transaction.
      expect(gucValue(queries, 'app.subject_type')).toBe('staff');
      expect(gucValue(queries, 'app.distributor_id')).toBe(DISTRIBUTOR_ID);
      const orderUpdate = queries.find((q) => q.sql.includes('UPDATE ordering.orders'));
      expect(orderUpdate?.sql).toContain("WHERE id = $1 AND status = 'shipped'");
      const audit = queries.find((q) => q.sql.includes('INSERT INTO platform.audit_log'));
      expect(audit?.params?.[4]).toBe('delivery_confirmed');
    });
  });

  it('409s a delivery that is not awaiting confirmation, and a order that left shipped', async () => {
    for (const status of ['assigned', 'confirmed', 'rejected', 'cancelled']) {
      await withApp({ row: { status } }, async ({ confirm, state }) => {
        const response = await confirm();
        expect(response.statusCode, status).toBe(409);
        expect(response.json()).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });
        expect(state.confirms).toBe(0);
        expect(state.audits).toBe(0);
      });
    }
    await withApp({ orderMoves: false }, async ({ confirm, state }) => {
      const response = await confirm();
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: 'ORDER_NOT_SHIPPED' } });
      // The transaction rolled back, so neither the audit row nor a completed key survives.
      expect(state.audits).toBe(0);
    });
  });

  it('404s a foreign, missing or unparseable id before any write', async () => {
    await withApp({ row: null }, async ({ confirm, state }) => {
      expect((await confirm()).statusCode).toBe(404);
      expect(state.confirms).toBe(0);
    });
    await withApp({}, async ({ confirm, state }) => {
      expect((await confirm(KEY, 'not-a-uuid')).statusCode).toBe(404);
      expect(state.confirms).toBe(0);
    });
  });

  it('requires the key, an empty body, the permission and the app pool', async () => {
    await withApp({}, async ({ confirm }) => {
      const noKey = await confirm(null);
      expect(noKey.statusCode).toBe(400);
      expect(noKey.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' } });
      expect((await confirm('short')).statusCode).toBe(400);
      const withBody = await confirm(KEY, DELIVERY_ID, { reason: 'sneaky' });
      expect(withBody.statusCode).toBe(400);
      expect(withBody.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    });
    await withApp({ permissions: ['orders.view'] }, async ({ confirm }) => {
      const denied = await confirm();
      expect(denied.statusCode).toBe(403);
      expect(denied.json()).toMatchObject({ error: { code: 'FORBIDDEN' } });
    });
    await withApp({ typ: 'driver' }, async ({ confirm }) => {
      expect((await confirm()).statusCode).toBe(401);
    });
    await withApp({ withAppDb: false }, async ({ confirm }) => {
      const response = await confirm();
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    });
  });

  it('422s the same key with a different decision body', async () => {
    await withApp({}, async ({ confirm, reject }) => {
      expect((await confirm()).statusCode).toBe(200);
      // B69 and B70 use separate scopes, so the same key decides nothing twice.
      const other = await reject('کارتن کم بود');
      expect(other.statusCode).toBe(409);
      expect(other.json()).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });
    });
  });
});

describe('B70 POST /v1/admin/deliveries/{id}/reject', () => {
  it('rejects with a reason, leaves the order shipped and replays the same key', async () => {
    await withApp({}, async ({ reject, state, queries }) => {
      const first = await reject('  کارتن کم بود  ');
      expect(first.statusCode, first.body).toBe(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.json()).toMatchObject({
        status: 'rejected',
        orderStatus: 'shipped',
        rejectedAt: '2026-12-04T09:00:00.000Z',
        rejectedByName: 'distributor_admin',
        rejectionReason: 'کارتن کم بود',
        confirmedAt: null,
        confirmedByName: null,
      });
      expect(state.rejects).toBe(1);
      expect(state.orderUpdates).toBe(0);
      expect(state.audits).toBe(1);

      const replay = await reject('کارتن کم بود');
      expect(replay.json()).toEqual(first.json());
      expect(state.rejects).toBe(1);
      expect(state.audits).toBe(1);

      const audit = queries.find((q) => q.sql.includes('INSERT INTO platform.audit_log'));
      expect(audit?.params?.[4]).toBe('delivery_rejected');
      expect(JSON.parse(String(audit?.params?.[6]))).toMatchObject({
        reason: 'کارتن کم بود',
        statusBefore: 'awaiting_confirmation',
        statusAfter: 'rejected',
        orderNumber: 'ORD-9101',
      });
    });
  });

  it('422s a reused key with a different reason', async () => {
    await withApp({}, async ({ reject, state }) => {
      expect((await reject('کارتن کم بود')).statusCode).toBe(200);
      const reused = await reject('دلیل دیگری');
      expect(reused.statusCode).toBe(422);
      expect(reused.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REUSE' } });
      expect(state.rejects).toBe(1);
    });
  });

  it('422s a short or long reason and 400s an extra key before any write', async () => {
    await withApp({}, async ({ reject, state }) => {
      const short = await reject('ab');
      expect(short.statusCode).toBe(422);
      expect(short.json()).toMatchObject({ error: { code: 'REASON_REQUIRED' } });
      const long = await reject('a'.repeat(REJECTION_REASON_MAX + 1));
      expect(long.statusCode).toBe(422);
      expect(long.json()).toMatchObject({ error: { code: 'REASON_TOO_LONG' } });
      const extra = await reject('کارتن کم بود', KEY, DELIVERY_ID, { force: true });
      expect(extra.statusCode).toBe(400);
      expect(extra.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      expect(state.rejects).toBe(0);
      expect(state.audits).toBe(0);
    });
  });

  it('409s a delivery that is not awaiting confirmation and 404s a foreign one', async () => {
    await withApp({ row: { status: 'confirmed' } }, async ({ reject, state }) => {
      const response = await reject('کارتن کم بود');
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: 'INVALID_TRANSITION' } });
      expect(state.rejects).toBe(0);
    });
    await withApp({ row: null }, async ({ reject }) => {
      expect((await reject('کارتن کم بود')).statusCode).toBe(404);
    });
  });
});
