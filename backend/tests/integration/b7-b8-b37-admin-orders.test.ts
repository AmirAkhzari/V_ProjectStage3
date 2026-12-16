import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import type { DriverAuthRuntime } from '../../src/modules/identity/application/driverAuth.js';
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

const uid = (p: string, t: string) => `${p}-0000-4000-8000-0000000000${t}`;
const [DIST_A, DIST_B] = [uid('11111111', '01'), uid('11111111', '02')];
const [STAFF_A, SUPER_ADMIN, DRIVER_A, RETAILER_A, RETAILER_B, RETAILER_EMPTY] = [
  'a1',
  'a2',
  'd1',
  'c1',
  'c2',
  'c3',
].map((t) => uid('22222222', t)) as [string, string, string, string, string, string];
const [SHOP_A, SHOP_B] = [uid('33333333', '01'), uid('33333333', '02')];
const [ORD_A_WAIT, ORD_A_FREE, ORD_B] = [
  uid('44444444', '01'),
  uid('44444444', '02'),
  uid('44444444', '03'),
];
const DELIV_WAIT = uid('55555555', '01');

describe('B7/B8/B37 Admin Orders & Retailer Orders (PG16 + Redis + EdDSA)', () => {
  let pgRoles: Awaited<ReturnType<typeof startPostgresWithRoles>>;
  let redisBox: Awaited<ReturnType<typeof startRedis>>;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let identityPool: pg.Pool;
  let redis: ReturnType<typeof createRedis>;
  let app: App;
  let tokStaffA = '';
  let tokSuper = '';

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
      `INSERT INTO tenancy.distributors (id, name, status, created_at)
       VALUES ($1, 'پخش الف', 'active', now()), ($2, 'پخش ب', 'active', now())`,
      [DIST_A, DIST_B],
    );
    await ownerPool.query(
      `INSERT INTO identity.accounts (id, typ, phone, status, session_version, must_change_password, created_at)
       VALUES ($1,'staff','+989120002001','active',0,false,now()),
              ($2,'staff','+989120002002','active',0,false,now()),
              ($3,'driver','+989120002003','active',0,false,now()),
              ($4,'shopkeeper','+989120002004','active',0,false,now()),
              ($5,'shopkeeper','+989120002005','active',0,false,now()),
              ($6,'shopkeeper','+989120002006','active',0,false,now())`,
      [STAFF_A, SUPER_ADMIN, DRIVER_A, RETAILER_A, RETAILER_B, RETAILER_EMPTY],
    );
    await ownerPool.query(
      `INSERT INTO identity.accounts (id, typ, phone, username_norm, status, session_version, must_change_password, created_at)
       VALUES ($1,'driver',NULL,'mehdi.driver','active',0,false,now())
       ON CONFLICT (id) DO UPDATE SET username_norm = 'mehdi.driver'`,
      [DRIVER_A],
    );
    await ownerPool.query(
      `INSERT INTO identity.driver_credentials (account_id, distributor_id, password_hash)
       VALUES ($1, $2, 'x')`,
      [DRIVER_A, DIST_A],
    );
    const perms = ['orders.view', 'retailers.view'];
    await ownerPool.query(
      `INSERT INTO identity.staff_memberships (account_id, role, distributor_id, permissions)
       VALUES ($1, 'distributor_admin', $2, $3::text[]),
              ($4, 'super_admin', NULL, $3::text[])`,
      [STAFF_A, DIST_A, perms, SUPER_ADMIN],
    );
    await ownerPool.query(
      `INSERT INTO customers.shopkeepers (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1,$1,'09120002004','فروشگاه طلوع',$4,'active',now()),
              ($2,$2,'09120002005','فروشگاه سپید',$5,'active',now()),
              ($3,$3,'09120002006','فروشگاه خالی',$4,'active',now())`,
      [RETAILER_A, RETAILER_B, RETAILER_EMPTY, DIST_A, DIST_B],
    );
    await ownerPool.query(
      `INSERT INTO customers.shops (id, distributor_id, name, phone, city, address)
       VALUES ($1, $3, 'فروشگاه طلوع', '+989120002004', 'تهران', 'تهران، ولیعصر'),
              ($2, $4, 'فروشگاه سپید', '+989120002005', 'شیراز', 'شیراز، زند')`,
      [SHOP_A, SHOP_B, DIST_A, DIST_B],
    );
    await ownerPool.query(
      `INSERT INTO ordering.orders
         (id, distributor_id, shop_id, shopkeeper_id, number, status, delivery_date, delivery_slot,
          subtotal, discount, delivery_fee, total, distributor_name, address_label, created_at)
       VALUES
         ($1, $4, $6, $8, 'ORD-A1', 'shipped', '2026-12-16', '10:00', 250000, 50000, 0, 200000, 'پخش الف', 'تهران، ولیعصر', '2026-12-16T09:00:00.000Z'),
         ($2, $4, $6, $8, 'ORD-A2', 'packing', '2026-12-16', '14:00', 120000, 0, 0, 120000, 'پخش الف', 'تهران، ولیعصر', '2026-12-16T08:00:00.000Z'),
         ($3, $5, $7, $9, 'ORD-B1', 'confirmed', '2026-12-16', '10:00', 400000, 0, 0, 400000, 'پخش ب', 'شیراز، زند', '2026-12-16T10:00:00.000Z')`,
      [ORD_A_WAIT, ORD_A_FREE, ORD_B, DIST_A, DIST_B, SHOP_A, SHOP_B, RETAILER_A, RETAILER_B],
    );
    await ownerPool.query(
      `INSERT INTO ordering.order_items (id, distributor_id, order_id, name, qty, units_per_carton, unit_price)
       VALUES ($1, $3, $2, 'شکر سفید', 2, 10, 125000)`,
      [randomUUID(), ORD_A_WAIT, DIST_A],
    );
    await ownerPool.query(
      `INSERT INTO delivery.assignments (id, distributor_id, order_id, driver_id, sequence, status, assigned_at, updated_at)
       VALUES ($1, $2, $3, $4, 1, 'awaiting_confirmation', now(), now())`,
      [DELIV_WAIT, DIST_A, ORD_A_WAIT, DRIVER_A],
    );

    const sign = async (id: string, did?: string) => {
      const sid = randomUUID();
      await ownerPool.query(
        `INSERT INTO identity.sessions (sid, account_id, typ, family_id, created_at, last_used_at, absolute_expires_at)
         VALUES ($1, $2, 'staff', $3, now(), now(), $4)`,
        [sid, id, randomUUID(), new Date(Date.now() + 86_400_000)],
      );
      return jwt.sign({ sub: id, typ: 'staff', sid, sv: 0, ...(did ? { did } : {}) });
    };
    tokStaffA = await sign(STAFF_A, DIST_A);
    tokSuper = await sign(SUPER_ADMIN);

    app = await buildApp({
      config: testConfig(),
      healthChecks: [],
      verifier: jwt,
      sessionAuthority: authority,
      appDb: appPool,
      driverAuth: { identityPool } as unknown as DriverAuthRuntime,
    });
  }, 180_000);

  afterAll(async () => {
    await app?.close();
    await redis?.quit().catch(() => redis?.disconnect());
    await Promise.all([identityPool?.end(), appPool?.end(), ownerPool?.end()]);
    await redisBox?.stop();
    await pgRoles?.postgres.stop();
  });

  it('enforces tenant RLS and filters on B7/B8/B37 in real PG16', async () => {
    const aList = await app.inject({
      method: 'GET',
      url: '/v1/admin/orders',
      headers: { authorization: `Bearer ${tokStaffA}` },
    });
    expect(aList.statusCode).toBe(200);
    const aRows = aList.json() as Array<{
      id: string;
      total: number;
      delivery: { driverName: string } | null;
      items: Array<{ unitPrice: number; lineTotal: number }>;
    }>;
    expect(aRows.map((o) => o.id)).toEqual([ORD_A_WAIT, ORD_A_FREE]);
    expect(aRows[0]).toMatchObject({
      id: ORD_A_WAIT,
      total: 200000,
      delivery: { driverName: 'mehdi.driver' },
      items: [{ unitPrice: 125000, lineTotal: 250000 }],
    });

    const unassigned = await app.inject({
      method: 'GET',
      url: '/v1/admin/orders?driver=unassigned',
      headers: { authorization: `Bearer ${tokStaffA}` },
    });
    expect(unassigned.statusCode).toBe(200);
    expect((unassigned.json() as Array<{ id: string }>).map((o) => o.id)).toEqual([ORD_A_FREE]);

    const awaiting = await app.inject({
      method: 'GET',
      url: '/v1/admin/orders?driver=awaiting',
      headers: { authorization: `Bearer ${tokStaffA}` },
    });
    expect(awaiting.statusCode).toBe(200);
    expect((awaiting.json() as Array<{ id: string }>).map((o) => o.id)).toEqual([ORD_A_WAIT]);

    // Super admin sees both tenants unscoped, and only DIST_B when scoped via X-Scope-Distributor.
    const superAll = await app.inject({
      method: 'GET',
      url: '/v1/admin/orders',
      headers: { authorization: `Bearer ${tokSuper}` },
    });
    expect(superAll.statusCode).toBe(200);
    expect((superAll.json() as Array<{ id: string }>).map((o) => o.id)).toEqual([
      ORD_B,
      ORD_A_WAIT,
      ORD_A_FREE,
    ]);

    const superScoped = await app.inject({
      method: 'GET',
      url: '/v1/admin/orders?city=%D8%B4%DB%8C%D8%B1%D8%A7%D8%B2',
      headers: { authorization: `Bearer ${tokSuper}`, 'x-scope-distributor': DIST_B },
    });
    expect(superScoped.statusCode).toBe(200);
    expect((superScoped.json() as Array<{ id: string }>).map((o) => o.id)).toEqual([ORD_B]);

    // B8 isolation: staff A sees ORD_A_WAIT, 404 on foreign ORD_B.
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/admin/orders/${ORD_A_WAIT}`,
          headers: { authorization: `Bearer ${tokStaffA}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/admin/orders/${ORD_B}`,
          headers: { authorization: `Bearer ${tokStaffA}` },
        })
      ).statusCode,
    ).toBe(404);

    // B37 retailer orders: RETAILER_A returns 2, RETAILER_EMPTY returns [], foreign RETAILER_B returns 404.
    const rA = await app.inject({
      method: 'GET',
      url: `/v1/admin/retailers/${RETAILER_A}/orders`,
      headers: { authorization: `Bearer ${tokStaffA}` },
    });
    expect(rA.statusCode).toBe(200);
    expect((rA.json() as Array<{ id: string }>).map((o) => o.id)).toEqual([ORD_A_WAIT, ORD_A_FREE]);

    const rEmpty = await app.inject({
      method: 'GET',
      url: `/v1/admin/retailers/${RETAILER_EMPTY}/orders`,
      headers: { authorization: `Bearer ${tokStaffA}` },
    });
    expect(rEmpty.statusCode).toBe(200);
    expect(rEmpty.json()).toEqual([]);

    const rForeign = await app.inject({
      method: 'GET',
      url: `/v1/admin/retailers/${RETAILER_B}/orders`,
      headers: { authorization: `Bearer ${tokStaffA}` },
    });
    expect(rForeign.statusCode).toBe(404);
  });
});
