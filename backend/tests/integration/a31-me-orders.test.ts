import { randomUUID } from 'node:crypto';
import { jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import { PgSessionStore } from '../../src/modules/identity/infra/session/pgSessionStore.js';
import { ORDER_STATUSES } from '../../src/modules/ordering/domain/orderStatus.js';
import { listShopkeeperOrders } from '../../src/modules/ordering/infra/repositories/appOrdersRepository.js';
import {
  EddsaAccessTokenService,
  generateEd25519Key,
  type Ed25519SigningKey,
} from '../../src/platform/auth/eddsa.js';
import type { AccessTokenVerifier, SubjectType } from '../../src/platform/auth/jwt.js';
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
const [D1, D2_INACTIVE] = ['01', '02'].map((t) => uid('11111111', t)) as [string, string];
const [SHOP_1, SHOP_2] = ['01', '02'].map((t) => uid('22222222', t)) as [string, string];
const shopAccounts = ['a1', 'a2', 'a3', 'a4', 'ff', 'ee', 'd1', 'd2'].map((t) =>
  uid('33333333', t),
);
const [S1, S2, S_EMPTY, S_BLOCKED, S_MISSING, INACTIVE_ACC, STAFF_ID, DRIVER_ID] = shopAccounts as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];
const [TIE_LO, TIE_HI] = [uid('44444444', '01'), uid('44444444', '02')] as const;

const expectHeaders = (h: Record<string, unknown>) => {
  expect(h['cache-control']).toBe('private, no-store');
  expect(h['x-content-type-options']).toBe('nosniff');
  expect(String(h['vary'] ?? '').toLowerCase()).not.toContain('authorization');
  expect(Boolean(h['x-request-id'])).toBe(true);
};
const hit = (a: App, tok?: string, url = '/v1/app/me/orders') =>
  a.inject({ method: 'GET', url, headers: tok ? { authorization: `Bearer ${tok}` } : {} });

describe('A31 GET /v1/app/me/orders (PG16 + Redis + EdDSA)', () => {
  let pgRoles: Awaited<ReturnType<typeof startPostgresWithRoles>>;
  let redisBox: Awaited<ReturnType<typeof startRedis>>;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let identityPool: pg.Pool;
  let redis: ReturnType<typeof createRedis>;
  let authority: RedisPgSessionAuthority;
  let key: Ed25519SigningKey;
  let jwt: EddsaAccessTokenService;
  let app: App;
  let observedDistGuc: string | null = 'UNSET_PROBE';
  const tok: Record<string, string> = {};
  let staffSid = '';
  let driverSid = '';
  const q = (sql: string, p?: unknown[]) => ownerPool.query(sql, p);

  const seedSession = async (
    accountId: string,
    typ: 'shopkeeper' | 'staff' | 'driver',
    did?: string,
  ) => {
    const sid = randomUUID();
    await q(
      `INSERT INTO identity.sessions (sid, account_id, typ, family_id, created_at, last_used_at, absolute_expires_at) VALUES ($1,$2,$3,$4,now(),now(),$5)`,
      [sid, accountId, typ, randomUUID(), new Date(Date.now() + 86_400_000)],
    );
    return {
      token: await jwt.sign({ sub: accountId, typ, sid, sv: 0, ...(did ? { did } : {}) }),
      sid,
    };
  };

  beforeAll(async () => {
    pgRoles = await startPostgresWithRoles();
    redisBox = await startRedis();
    ownerPool = new pg.Pool({ connectionString: pgRoles.ownerUrl, max: 2 });
    appPool = new pg.Pool({ connectionString: pgRoles.appUrl, max: 4 });
    identityPool = new pg.Pool(fallbackPoolOptions(pgRoles.identityUrl));
    [ownerPool, appPool, identityPool].forEach(attachPgTeardownGuard);
    redis = createRedis(redisBox.getConnectionUrl());
    await redis.connect();
    authority = new RedisPgSessionAuthority(redis, new PgSessionStore(identityPool));
    key = await generateEd25519Key('k1');
    jwt = new EddsaAccessTokenService({ iss: 'vproject', activeKid: 'k1', keys: [key] });

    await q(
      `INSERT INTO identity.accounts (id, typ, phone, status, session_version, must_change_password, created_at)
       VALUES ($1,'shopkeeper','+989120000001','active',0,false,now()), ($2,'shopkeeper','+989120000002','active',0,false,now()),
              ($3,'shopkeeper','+989120000003','active',0,false,now()), ($4,'shopkeeper','+989120000004','active',0,false,now()),
              ($5,'shopkeeper','+989120000005','active',0,false,now()), ($6,'shopkeeper','+989120000006','inactive',0,false,now()),
              ($7,'staff','+989120000007','active',0,false,now()), ($8,'driver','+989120000008','active',0,false,now())`,
      [S1, S2, S_EMPTY, S_BLOCKED, S_MISSING, INACTIVE_ACC, STAFF_ID, DRIVER_ID],
    );
    await q(
      `INSERT INTO identity.staff_memberships (account_id, role, distributor_id, permissions) VALUES ($1,'distributor_admin',$2,ARRAY['orders.view']::text[])`,
      [STAFF_ID, D1],
    );
    await q(
      `INSERT INTO identity.driver_credentials (account_id, distributor_id, password_hash) VALUES ($1,$2,'x')`,
      [DRIVER_ID, D1],
    );
    await q(
      `INSERT INTO tenancy.distributors (id, name, status, created_at) VALUES ($1,'پخش الف','active',now()), ($2,'پخش بسته','inactive',now())`,
      [D1, D2_INACTIVE],
    );
    await q(
      `INSERT INTO customers.shopkeepers (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1,$1,'09120000001','S1',$5,'active',now()), ($2,$2,'09120000002','S2',$5,'active',now()), ($3,$3,'09120000003','SE',$5,'active',now()), ($4,$4,'09120000004','SB',$5,'blocked',now())`,
      [S1, S2, S_EMPTY, S_BLOCKED, D1],
    );
    await q(
      `INSERT INTO customers.shops (id, distributor_id, name, address) VALUES ($1,$3,'Stop1','T1'), ($2,$4,'Stop2','T2')`,
      [SHOP_1, SHOP_2, D1, D2_INACTIVE],
    );

    const s1Ids = [TIE_LO, TIE_HI, ...[3, 4, 5, 6, 7].map((n) => uid('44444444', `0${n}`))];
    const isB = (i: number) => i === 1;
    const vals = ORDER_STATUSES.map((st, i) => [
      s1Ids[i],
      isB(i) ? D2_INACTIVE : D1,
      isB(i) ? SHOP_2 : SHOP_1,
      S1,
      `S1-${i + 1}`,
      st,
      i < 2 ? '2026-12-10T10:00:00.123Z' : `2026-12-0${i}T10:00:00.000Z`,
      isB(i) ? 'پخش بسته' : 'پخش الف',
    ]);
    await q(
      `INSERT INTO ordering.orders (id, distributor_id, shop_id, shopkeeper_id, number, status, delivery_date, delivery_slot, created_at, distributor_name, subtotal, discount, delivery_fee, total, address_label, instructions, cancel_reason)
       SELECT x.id, x.d, x.s, x.k, x.n, x.st, '2026-12-15', '10:00', x.ts, x.dn, 300000, 50000, 0, 250000, 'تهران، ولیعصر', 'hidden-note', 'hidden-reason'
       FROM unnest($1::uuid[], $2::uuid[], $3::uuid[], $4::uuid[], $5::text[], $6::text[], $7::timestamptz[], $8::text[]) AS x(id, d, s, k, n, st, ts, dn)`,
      [0, 1, 2, 3, 4, 5, 6, 7].map((c) => vals.map((r) => r[c])),
    );
    await q(
      `INSERT INTO ordering.order_items (id, distributor_id, order_id, name, qty, units_per_carton, unit_price, image_url, offer_id, barcode)
       VALUES ($1,$4,$6,'نوشابه',2,6,100000,'javascript:alert(1)',$7,'111'), ($2,$4,$6,'آب',1,12,50000,'/img/w.png',NULL,NULL), ($3,$5,$6,'چای',1,1,0,'https://cdn.example.com/t.jpg',NULL,NULL)`,
      [
        uid('55555555', '01'),
        uid('55555555', '02'),
        uid('55555555', '03'),
        D1,
        D2_INACTIVE,
        TIE_HI,
        uid('66666666', '01'),
      ],
    );
    await q(
      `INSERT INTO ordering.orders (id, distributor_id, shop_id, shopkeeper_id, number, status, delivery_date, delivery_slot, created_at) VALUES ($1,$2,$3,NULL,'LEGACY-1','confirmed','2026-12-15','10:00',now())`,
      [uid('44444444', 'ff'), D1, SHOP_1],
    );
    await q(
      `INSERT INTO ordering.orders (id, distributor_id, shop_id, shopkeeper_id, number, status, delivery_date, delivery_slot, created_at, distributor_name, subtotal, discount, delivery_fee, total, address_label)
       SELECT gen_random_uuid(), $1, $2, $3, 'S2-' || LPAD(n::text, 3, '0'), 'pending', '2026-12-15', '12:00', timestamptz '2026-12-01T00:00:00Z' + (n * interval '1 minute'), 'پخش الف', 10000, 0, 0, 10000, 'آدرس'
       FROM generate_series(1, 101) AS n`,
      [D1, SHOP_1, S2],
    );

    const accKeys = ['s1', 's2', 'empty', 'blocked', 'missing', 'inact'] as const;
    for (let i = 0; i < accKeys.length; i++) {
      tok[accKeys[i]!] = (await seedSession(shopAccounts[i]!, 'shopkeeper')).token;
    }
    const rev = await seedSession(S1, 'shopkeeper');
    tok['revoked'] = rev.token;
    await q(`UPDATE identity.sessions SET revoked_at=now(), revoke_reason='logout' WHERE sid=$1`, [
      rev.sid,
    ]);
    await authority.deny([rev.sid]);
    ({ token: tok['staff']!, sid: staffSid } = await seedSession(STAFF_ID, 'staff'));
    ({ token: tok['driver']!, sid: driverSid } = await seedSession(DRIVER_ID, 'driver', DRIVER_ID));
    const past = () => new Date(Date.now() - 3_600_000);
    const expJwt = new EddsaAccessTokenService({
      iss: 'vproject',
      activeKid: 'k1',
      keys: [key],
      now: past,
    });
    const expSid = (await seedSession(S1, 'shopkeeper')).sid;
    tok['expired'] = await expJwt.sign({ sub: S1, typ: 'shopkeeper', sid: expSid, sv: 0 });
    const config = testConfig({
      DATABASE_URL_APP: pgRoles.appUrl,
      REDIS_URL: redisBox.getConnectionUrl(),
    });
    const appOrderTxProbe = async (c: pg.PoolClient) => {
      const r = await c.query<{ d: string | null }>(
        "SELECT current_setting('app.distributor_id', true) AS d",
      );
      observedDistGuc = r.rows[0]?.d ?? null;
    };
    app = await buildApp({
      config,
      healthChecks: [],
      verifier: jwt,
      sessionAuthority: authority,
      appDb: appPool,
      appOrderTxProbe,
    });
  }, 180_000);

  afterAll(async () => {
    await Promise.all([app?.close(), redis?.quit().catch(() => redis.disconnect())]);
    await Promise.all([appPool?.end(), identityPool?.end(), ownerPool?.end()]);
    await Promise.all([redisBox?.stop(), pgRoles?.postgres.stop()]);
  });

  it('returns caller-only bare array ordered newest first with tie-break, all 7 clientStatus values, snapshots, and safe items', async () => {
    const res = await hit(app, tok['s1']);
    expect(res.statusCode, res.body).toBe(200);
    expectHeaders(res.headers);
    const list = res.json() as Array<
      Record<string, unknown> & { items: Array<Record<string, unknown>> }
    >;
    expect(Array.isArray(list)).toBe(true);
    expect(list).toHaveLength(7);
    expect(list.map((o) => o['id']).slice(0, 2)).toEqual([TIE_HI, TIE_LO]);
    expect(list.map((o) => o['distributorName'])).toContain('پخش بسته');
    expect(observedDistGuc === null || observedDistGuc === '').toBe(true);
    const bySt = Object.fromEntries(list.map((o) => [o['status'], o['clientStatus']]));
    expect(ORDER_STATUSES.map((s) => bySt[s])).toEqual([
      'current',
      'current',
      'current',
      'current',
      'current',
      'delivered',
      'cancelled',
    ]);

    const expectedKeys =
      'addressLabel clientStatus createdAt deliveryDate deliveryFee deliverySlot discount distributorId distributorName id items number status subtotal total'.split(
        ' ',
      );
    const forbidden =
      'shopId shop_id shopkeeperId shopkeeper_id instructions cancelReason deliveryCode verification_code'.split(
        ' ',
      );
    for (const o of list) {
      expect(Object.keys(o).sort()).toEqual(expectedKeys);
      expect(typeof o['total']).toBe('number');
      for (const bad of forbidden) expect(Object.hasOwn(o, bad)).toBe(false);
    }
    expect(list[0]!.items.map((i) => [i['name'], i['img']])).toEqual([
      ['آب', '/img/w.png'],
      ['نوشابه', ''],
      ['چای', 'https://cdn.example.com/t.jpg'],
    ]);
    expect(
      (await hit(app, tok['s1'], '/v1/app/me/orders?status=delivered&limit=1')).json(),
    ).toHaveLength(7);

    expect(await listShopkeeperOrders(ownerPool as unknown as pg.PoolClient, S1)).toHaveLength(7);
  });

  it('caps at 100 newest orders, returns [] for empty shop, and 404 for blocked/missing shop', async () => {
    const res101 = await hit(app, tok['s2']);
    expect(res101.statusCode).toBe(200);
    const list101 = res101.json() as Array<{ number: string }>;
    expect(list101).toHaveLength(100);
    expect([list101[0]!.number, list101[99]!.number]).toEqual(['S2-101', 'S2-002']);

    const empty = await hit(app, tok['empty']);
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual([]);

    for (const k of ['blocked', 'missing'] as const) {
      const r = await hit(app, tok[k]);
      expect(r.statusCode).toBe(404);
      expectHeaders(r.headers);
      expect(r.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'Resource not found' } });
    }
  });

  it('enforces real EdDSA auth matrix, spoofing 400, missing appDb 503, and HTTP pooled GUC isolation (A19B-1)', async () => {
    for (const bad of [
      ['undefined', undefined, 'UNAUTHENTICATED'],
      ['bad', 'bad.jwt.tok', 'UNAUTHENTICATED'],
      ['exp', tok['expired'], 'UNAUTHENTICATED'],
      ['rev', tok['revoked'], 'SESSION_REVOKED'],
      ['inact', tok['inact'], 'SESSION_REVOKED'],
      ['staff', tok['staff'], 'UNAUTHENTICATED'],
      ['driver', tok['driver'], 'UNAUTHENTICATED'],
    ] as const) {
      const r = await hit(app, bad[1]);
      expect(r.statusCode, bad[0]).toBe(401);
      expectHeaders(r.headers);
      expect(r.json()).toMatchObject({ error: { code: bad[2] } });
    }

    const tempApp = async (
      o: { v?: AccessTokenVerifier; db?: pg.Pool },
      fn: (a: App) => Promise<void>,
    ) => {
      const cfg = testConfig();
      const a = await buildApp({
        config: cfg,
        healthChecks: [],
        verifier: o.v ?? jwt,
        sessionAuthority: authority,
        ...(o.db ? { appDb: o.db } : {}),
      });
      try {
        await fn(a);
      } finally {
        await a.close();
      }
    };

    const appAudSigner = new EddsaAccessTokenService({
      iss: 'vproject',
      activeKid: 'k1',
      keys: [key],
      audience: 'app',
    });
    const audV: AccessTokenVerifier = {
      verify: async (t) => {
        const { payload } = await jwtVerify(t, key.publicKey, {
          issuer: 'vproject',
          audience: 'app',
        });
        return {
          sub: payload.sub as string,
          typ: payload['typ'] as SubjectType,
          sid: payload['sid'] as string,
          sv: payload['sv'] as number,
        };
      },
    };
    await tempApp({ v: audV, db: appPool }, async (a) => {
      for (const [sub, typ, sid, did] of [
        [STAFF_ID, 'staff', staffSid, undefined],
        [DRIVER_ID, 'driver', driverSid, DRIVER_ID],
      ] as const) {
        const tokBad = await appAudSigner.sign({ sub, typ, sid, sv: 0, ...(did ? { did } : {}) });
        const r = await hit(a, tokBad);
        expect(r.statusCode).toBe(401);
        expect(r.json()).toMatchObject({ error: { code: 'TOKEN_TYPE_MISMATCH' } });
        expectHeaders(r.headers);
      }
    });

    const spoof = await hit(app, tok['s1'], `/v1/app/me/orders?shopkeeperId=${S2}`);
    expect(spoof.statusCode).toBe(400);
    expectHeaders(spoof.headers);

    const singlePool = new pg.Pool({ connectionString: pgRoles.appUrl, max: 1 });
    attachPgTeardownGuard(singlePool);
    try {
      await tempApp({ db: singlePool }, async (a) => {
        expect((await hit(a, tok['s1'])).statusCode).toBe(200);
        expect((await singlePool.query('SELECT id FROM ordering.orders')).rows).toEqual([]);
      });
    } finally {
      await singlePool.end();
    }

    await tempApp({}, async (a) => {
      const r503 = await hit(a, tok['s1']);
      expect(r503.statusCode).toBe(503);
      expect(r503.headers['retry-after']).toBe('5');
      expectHeaders(r503.headers);
    });
  });
});
