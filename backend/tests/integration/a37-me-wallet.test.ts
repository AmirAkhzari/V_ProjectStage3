import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import { PgSessionStore } from '../../src/modules/identity/infra/session/pgSessionStore.js';
import { EddsaAccessTokenService, generateEd25519Key } from '../../src/platform/auth/eddsa.js';
import {
  fallbackPoolOptions,
  RedisPgSessionAuthority,
} from '../../src/platform/auth/sessionAuthority.js';
import { createRedis } from '../../src/platform/redis.js';
import { testConfig } from '../helpers/config.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  startRedis,
} from '../helpers/containers.js';
import {
  assertShopkeeperGucsClean,
  createRecordingPool,
  type RecordingPool,
} from '../helpers/recordingPool.js';

const uid = (p: string, t: string) => `${p}-0000-4000-8000-0000000000${t}`;
const DIST_1 = uid('11111111', '01');
const [S1, S2, S_EMPTY, S_BLOCKED, S_MISSING, STAFF_ID, DRIVER_ID] = [
  'a1',
  'a2',
  'a3',
  'a4',
  'ff',
  'd1',
  'd2',
].map((t) => uid('33333333', t)) as [string, string, string, string, string, string, string];
const [L1_TOPUP, L1_ORDER, L2_REFUND, L2_ADJ, TIE_LO, TIE_HI] = [
  '01',
  '02',
  '03',
  '04',
  '05',
  '06',
].map((t) => uid('55555555', t)) as [string, string, string, string, string, string];
const PAY_1 = uid('66666666', '01');
const ORD_1 = uid('77777777', '01');

describe('A37 GET /v1/app/me/wallet (PG16 + Redis + EdDSA)', () => {
  let pgRoles: Awaited<ReturnType<typeof startPostgresWithRoles>>;
  let redisBox: Awaited<ReturnType<typeof startRedis>>;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let identityPool: pg.Pool;
  let redis: ReturnType<typeof createRedis>;
  let recPool: RecordingPool;
  let app: App;
  const tokens: Record<string, string> = {};

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    redisBox = await startRedis();
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl, max: 2 });
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl, max: 4 });
    identityPool = new pg.Pool(fallbackPoolOptions(pgRoles.identityUrl));
    [ownerPool, appPool, identityPool].forEach(attachPgTeardownGuard);
    redis = createRedis(redisBox.getConnectionUrl());
    await redis.connect();
    const authority = new RedisPgSessionAuthority(redis, new PgSessionStore(identityPool));
    const jwt = new EddsaAccessTokenService({
      iss: 'vproject',
      activeKid: 'k1',
      keys: [await generateEd25519Key('k1')],
    });

    await ownerPool.query(
      `INSERT INTO identity.accounts (id, typ, phone, status, session_version, must_change_password, created_at)
       VALUES ($1,'shopkeeper','+989121000001','active',0,false,now()),
              ($2,'shopkeeper','+989121000002','active',0,false,now()),
              ($3,'shopkeeper','+989121000003','active',0,false,now()),
              ($4,'shopkeeper','+989121000004','active',0,false,now()),
              ($5,'shopkeeper','+989121000005','active',0,false,now()),
              ($6,'staff','+989121000006','active',0,false,now()),
              ($7,'driver','+989121000007','active',0,false,now())`,
      [S1, S2, S_EMPTY, S_BLOCKED, S_MISSING, STAFF_ID, DRIVER_ID],
    );
    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at)
       VALUES ($1, 'پخش کیف پول', 'active', now())`,
      [DIST_1],
    );
    await ownerPool.query(
      `INSERT INTO identity.staff_memberships (account_id, role, distributor_id, permissions)
       VALUES ($1, 'distributor_admin', $2, ARRAY['orders.view']::text[])`,
      [STAFF_ID, DIST_1],
    );
    await ownerPool.query(
      `INSERT INTO identity.driver_credentials (account_id, distributor_id, password_hash)
       VALUES ($1, $2, 'x')`,
      [DRIVER_ID, DIST_1],
    );
    await ownerPool.query(
      `INSERT INTO customers.shopkeepers (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1,$1,'09121000001','S1',$5,'active',now()),
              ($2,$2,'09121000002','S2',$5,'active',now()),
              ($3,$3,'09121000003','SE',$5,'active',now()),
              ($4,$4,'09121000004','SB',$5,'blocked',now())`,
      [S1, S2, S_EMPTY, S_BLOCKED, DIST_1],
    );
    await ownerPool.query(
      `INSERT INTO payment.payments (id, shopkeeper_id, kind, amount, status, provider, idempotency_key, paid_at, created_at, updated_at)
       VALUES ($1, $2, 'subscription', 8000000000, 'paid', 'mock', 'wallet-seed-pay-key-0001', now(), now(), now())`,
      [PAY_1, S1],
    );
    await ownerPool.query(
      `INSERT INTO payment.wallet_accounts (shopkeeper_id, balance, version)
       VALUES ($1, 5000000000, 2), ($2, 4000000000, 4)`,
      [S1, S2],
    );
    await ownerPool.query(
      `INSERT INTO payment.wallet_ledger
         (id, shopkeeper_id, amount, kind, idempotency_key, payment_id, order_id, note, actor_id, created_at)
       VALUES
         ($1, $7,  8000000000, 'topup',      'a37-seed-key-000001', $9, NULL, 'شارژ اولیه', NULL, '2026-12-16T08:00:00.000Z'),
         ($2, $7, -3000000000, 'order',      'a37-seed-key-000002', NULL, $10, NULL, NULL, '2026-12-16T09:00:00.000Z'),
         ($3, $8,  4500000000, 'refund',     'a37-seed-key-000003', NULL, NULL, 'بازگشت وجه', NULL, '2026-12-16T07:00:00.000Z'),
         ($4, $8,  -500000000, 'adjustment', 'a37-seed-key-000004', NULL, NULL, 'تعدیل', $11, '2026-12-16T08:00:00.000Z'),
         ($5, $8,   100000000, 'topup',      'a37-seed-key-000005', NULL, NULL, 'tie-lo', NULL, '2026-12-16T10:00:00.000Z'),
         ($6, $8,   200000000, 'topup',      'a37-seed-key-000006', NULL, NULL, 'tie-hi', NULL, '2026-12-16T10:00:00.000Z')`,
      [L1_TOPUP, L1_ORDER, L2_REFUND, L2_ADJ, TIE_LO, TIE_HI, S1, S2, PAY_1, ORD_1, STAFF_ID],
    );

    const sign = async (
      accountId: string,
      typ: 'shopkeeper' | 'staff' | 'driver',
      did?: string,
    ) => {
      const sid = randomUUID();
      await ownerPool.query(
        `INSERT INTO identity.sessions (sid, account_id, typ, family_id, created_at, last_used_at, absolute_expires_at)
         VALUES ($1, $2, $3, $4, now(), now(), $5)`,
        [sid, accountId, typ, randomUUID(), new Date(Date.now() + 86_400_000)],
      );
      return jwt.sign({ sub: accountId, typ, sid, sv: 0, ...(did ? { did } : {}) });
    };

    tokens['S1'] = await sign(S1, 'shopkeeper');
    tokens['S2'] = await sign(S2, 'shopkeeper');
    tokens['S_EMPTY'] = await sign(S_EMPTY, 'shopkeeper');
    tokens['S_BLOCKED'] = await sign(S_BLOCKED, 'shopkeeper');
    tokens['S_MISSING'] = await sign(S_MISSING, 'shopkeeper');
    tokens['STAFF'] = await sign(STAFF_ID, 'staff', DIST_1);
    tokens['DRIVER'] = await sign(DRIVER_ID, 'driver', DIST_1);

    recPool = createRecordingPool(appPool);
    app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier: jwt,
      sessionAuthority: authority,
      appDb: recPool,
    });
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await redis?.quit().catch(() => redis?.disconnect());
    await Promise.all([identityPool?.end(), appPool?.end(), ownerPool?.end()]);
    await redisBox?.stop();
    await pgRoles?.postgres.stop();
  });

  it('isolates shopkeeper wallets and ledger under RLS, handles empty/blocked states, and leaves A15/A34/A35 unmounted', async () => {
    recPool.resetRecords();

    const r1 = await app.inject({
      method: 'GET',
      url: '/v1/app/me/wallet',
      headers: { authorization: `Bearer ${tokens['S1']}` },
    });
    expect(r1.statusCode).toBe(200);
    expect(r1.headers['cache-control']).toBe('private, no-store');
    expect(r1.json()).toEqual({
      balance: 5_000_000_000,
      transactions: [
        {
          id: L1_ORDER,
          amount: -3_000_000_000,
          kind: 'order',
          status: 'success',
          note: null,
          paymentId: null,
          orderId: ORD_1,
          createdAt: '2026-12-16T09:00:00.000Z',
        },
        {
          id: L1_TOPUP,
          amount: 8_000_000_000,
          kind: 'topup',
          status: 'success',
          note: 'شارژ اولیه',
          paymentId: PAY_1,
          orderId: null,
          createdAt: '2026-12-16T08:00:00.000Z',
        },
      ],
    });
    assertShopkeeperGucsClean(recPool);

    const r2 = await app.inject({
      method: 'GET',
      url: '/v1/app/me/wallet',
      headers: { authorization: `Bearer ${tokens['S2']}` },
    });
    expect(r2.statusCode).toBe(200);
    expect(
      (r2.json() as { transactions: Array<{ id: string }> }).transactions.map((t) => t.id),
    ).toEqual([TIE_HI, TIE_LO, L2_ADJ, L2_REFUND]);

    const rEmpty = await app.inject({
      method: 'GET',
      url: '/v1/app/me/wallet',
      headers: { authorization: `Bearer ${tokens['S_EMPTY']}` },
    });
    expect(rEmpty.statusCode).toBe(200);
    expect(rEmpty.json()).toEqual({ balance: 0, transactions: [] });

    for (const bad of ['S_BLOCKED', 'S_MISSING']) {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/app/me/wallet',
        headers: { authorization: `Bearer ${tokens[bad]}` },
      });
      expect(res.statusCode).toBe(404);
    }

    for (const wrongRole of ['STAFF', 'DRIVER']) {
      const res = await app.inject({
        method: 'GET',
        url: '/v1/app/me/wallet',
        headers: { authorization: `Bearer ${tokens[wrongRole]}` },
      });
      expect(res.statusCode).toBe(401);
    }

    // FIX-PR1 containment: unmounted payment ops stay 404/401 as expected.
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/app/payments/${PAY_1}`,
          headers: { authorization: `Bearer ${tokens['S1']}` },
        })
      ).statusCode,
    ).toBe(404);
  });
});
