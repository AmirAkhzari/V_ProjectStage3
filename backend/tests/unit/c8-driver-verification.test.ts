import { describe, expect, it } from 'vitest';
import { buildApp, type App } from '../../src/app.js';
import { InMemoryIdempotencyStore } from '../../src/platform/http/idempotency.js';
import { testConfig } from '../helpers/config.js';
import { fakeTenantPool } from '../helpers/fakeTenantPool.js';
import { allowAllSessionAuthority } from '../helpers/sessionAuthority.js';

const ACCOUNT_ID = '02000000-0000-4000-8000-0000000000c8';
const SID = '02000000-0000-4000-8000-0000000000e8';
const DISTRIBUTOR_ID = '02000000-0000-4000-8000-0000000000d8';
const DELIVERY_ID = '02000000-0000-4000-8000-0000000000f8';
const ORDER_ID = '02000000-0000-4000-8000-0000000000a8';
const LOCKED_UNTIL = new Date('2026-11-25T09:00:00.000Z');

type Row = Record<string, unknown>;
type InjectResponse = Awaited<ReturnType<App['inject']>>;

const ITEMS: Row[] = [
  { id: '02000000-0000-4000-8000-0000000000b9', name: 'شیر ۱ لیتری', qty: 8, units_per_carton: 12 },
];

function taskRow(overrides: Row = {}): Row {
  return {
    id: DELIVERY_ID,
    sequence: 1,
    status: 'assigned',
    closed_reason: null,
    assigned_at: new Date('2026-11-25T06:30:00.000Z'),
    submitted_at: null,
    confirmed_at: null,
    rejected_at: null,
    rejection_reason: null,
    updated_at: new Date('2026-11-25T06:30:00.000Z'),
    order_id: ORDER_ID,
    order_number: 'ORD-6001',
    order_status: 'shipped',
    delivery_date: '2026-11-25',
    delivery_slot: '09:45',
    shop_name: 'سوپرمارکت آفتاب',
    shop_phone: '09121110022',
    shop_address: 'خیابان ولیعصر، پلاک ۱۲۴',
    shop_city: 'تهران',
    shop_lat: 35.7579,
    shop_lng: 51.4096,
    items_count: 1,
    cartons: 12,
    instructions: null,
    verification_code: '338061',
    verification_attempts: 0,
    verification_locked_until: null,
    locked: false,
    ...overrides,
  };
}

interface HarnessOptions {
  typ?: 'driver' | 'staff';
  row?: Row | null;
  withAppDb?: boolean;
}

interface HarnessState {
  row: Row | null;
  approvals: number;
}

async function withApp(
  options: HarnessOptions,
  run: (context: {
    post: (body: unknown, key?: string | null, id?: string) => Promise<InjectResponse>;
    state: HarnessState;
  }) => Promise<void>,
) {
  const typed = options.typ ?? 'driver';
  const state: HarnessState = {
    row: options.row === null ? null : taskRow(options.row ?? {}),
    approvals: 0,
  };
  const pool = fakeTenantPool((sql, params) => {
    if (sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('FROM delivery.assignments')) {
      return { rows: state.row ? [state.row] : [] };
    }
    if (sql.includes('RETURNING verification_locked_until')) {
      const next = Number(params?.[1] ?? 0);
      const lockedUntil = next >= 5 ? LOCKED_UNTIL : null;
      state.row = {
        ...state.row,
        verification_attempts: next,
        verification_locked_until: lockedUntil,
        locked: false,
      };
      return { rows: [{ verification_locked_until: lockedUntil }] };
    }
    if (sql.includes("SET status = 'awaiting_confirmation'")) {
      if (
        !state.row ||
        state.row['status'] !== 'assigned' ||
        state.row['verification_code'] !== params?.[1]
      ) {
        return { rows: [] };
      }
      state.approvals += 1;
      state.row = {
        ...state.row,
        status: 'awaiting_confirmation',
        submitted_at: new Date('2026-11-25T08:00:00.000Z'),
        verification_attempts: 0,
        verification_locked_until: null,
        locked: false,
      };
      return { rows: [{ id: DELIVERY_ID }] };
    }
    if (sql.includes('FROM ordering.order_items')) return { rows: ITEMS };
    return { rows: [] };
  });
  const built = await buildApp({
    config: testConfig(),
    healthChecks: [],
    verifier: { verify: () => Promise.resolve({ sub: ACCOUNT_ID, typ: typed, sid: SID, sv: 0 }) },
    sessionAuthority: allowAllSessionAuthority(typed, {
      accountId: ACCOUNT_ID,
      distributorId: DISTRIBUTOR_ID,
    }),
    deliveryIdempotency: new InMemoryIdempotencyStore(),
    ...(options.withAppDb === false ? {} : { appDb: pool.pool }),
  });
  const post = (
    body: unknown,
    key: string | null = 'idem-key-0123456789abcdef',
    id = DELIVERY_ID,
  ) =>
    built.inject({
      method: 'POST',
      url: `/v1/driver/deliveries/${id}/verification`,
      payload: body as object,
      headers: {
        authorization: 'Bearer tok',
        ...(key === null ? {} : { 'idempotency-key': key }),
      },
    });
  try {
    await run({ post, state });
  } finally {
    await built.close();
  }
}

describe('C8 POST /v1/driver/deliveries/{id}/verification', () => {
  it('accepts the right code, returns the fresh task and replays the same key without a second write', async () => {
    await withApp({}, async ({ post, state }) => {
      const first = await post({ code: '338061' });
      expect(first.statusCode, first.body).toBe(200);
      expect(first.headers['cache-control']).toBe('no-store');
      expect(first.json()).toMatchObject({
        ok: true,
        outcome: 'valid',
        task: {
          status: 'awaiting_confirmation',
          submittedAt: '2026-11-25T08:00:00.000Z',
          verification: {
            codeLength: 6,
            canSubmitCode: false,
            blockedReason: 'awaiting_confirmation',
            attemptsRemaining: 5,
            lockedUntil: null,
          },
        },
      });
      const replay = await post({ code: '338061' });
      expect(replay.json()).toEqual(first.json());
      expect(state.approvals).toBe(1);
    });
  });

  it('counts a wrong code, then locks the window on the fifth miss', async () => {
    await withApp({}, async ({ post, state }) => {
      const first = await post({ code: '000000' }, 'key-0-0123456789abcdef');
      expect(first.json()).toEqual({
        ok: false,
        outcome: 'invalid',
        attemptsRemaining: 4,
        lockedUntil: null,
      });
      let last = first;
      for (let attempt = 1; attempt < 5; attempt += 1) {
        last = await post({ code: '000000' }, `key-${attempt}-0123456789abcdef`);
      }
      expect(last.json()).toEqual({
        ok: false,
        outcome: 'rate_limited',
        attemptsRemaining: 0,
        lockedUntil: LOCKED_UNTIL.toISOString(),
      });
      expect(state.row?.['verification_attempts']).toBe(5);
    });
  });

  it('answers the terminal states before comparing the code', async () => {
    const cases: [Row, string, number | null][] = [
      [{ status: 'cancelled', closed_reason: null }, 'not_assigned', null],
      [{ status: 'cancelled', closed_reason: 'order_cancelled' }, 'order_cancelled', null],
      [{ status: 'confirmed' }, 'already_confirmed', null],
      [{ status: 'awaiting_confirmation' }, 'already_submitted', null],
      [{ status: 'rejected' }, 'not_assigned', null],
      [{ order_status: 'packing' }, 'not_dispatched', null],
      [{ verification_code: null }, 'not_dispatched', null],
      [
        { locked: true, verification_attempts: 5, verification_locked_until: LOCKED_UNTIL },
        'rate_limited',
        0,
      ],
    ];
    for (const [row, outcome, attemptsRemaining] of cases) {
      await withApp({ row }, async ({ post }) => {
        const response = await post({ code: '338061' });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ ok: false, outcome, attemptsRemaining });
      });
    }
    await withApp({ row: null }, async ({ post }) => {
      expect((await post({ code: '338061' })).json()).toMatchObject({
        ok: false,
        outcome: 'not_assigned',
      });
    });
    await withApp({}, async ({ post }) => {
      expect(
        (await post({ code: '338061' }, 'uuid-key-0123456789ab', 'not-a-uuid')).json(),
      ).toMatchObject({
        ok: false,
        outcome: 'not_assigned',
      });
    });
  });

  it('requires a key, a digits body, an unused key for a different code, and the app pool', async () => {
    await withApp({}, async ({ post }) => {
      const noKey = await post({ code: '338061' }, null);
      expect(noKey.statusCode).toBe(400);
      expect(noKey.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED' } });
      const badBody = await post({ code: 'abc' });
      expect(badBody.statusCode).toBe(400);
      expect(badBody.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
      const extra = await post({ code: '338061', force: true });
      expect(extra.statusCode).toBe(400);
      await post({ code: '338061' });
      const reuse = await post({ code: '000000' });
      expect(reuse.statusCode).toBe(422);
      expect(reuse.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_KEY_REUSE' } });
    });
    await withApp({ typ: 'staff' }, async ({ post }) => {
      const response = await post({ code: '338061' });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toMatchObject({ error: { code: 'TOKEN_TYPE_MISMATCH' } });
    });
    await withApp({ withAppDb: false }, async ({ post }) => {
      const response = await post({ code: '338061' });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: 'SERVICE_UNAVAILABLE' } });
    });
  });
});
