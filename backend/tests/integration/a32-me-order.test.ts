import { randomUUID } from 'node:crypto';
import { jwtVerify } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildApp, type App } from '../../src/app.js';
import { PgSessionStore } from '../../src/modules/identity/infra/session/pgSessionStore.js';
import { ORDER_STATUSES } from '../../src/modules/ordering/domain/orderStatus.js';
import { findShopkeeperOrderById } from '../../src/modules/ordering/infra/repositories/appOrdersRepository.js';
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
import {
  assertShopkeeperGucsClean,
  createRecordingPool,
  type RecordingPool,
} from '../helpers/recordingPool.js';

const uid = (p: string, t: string) => `${p}-abcd-4000-8000-0000000000${t}`;
const [D1, D2_INACT] = [uid('11111111', '01'), uid('11111111', '02')];
const [SHOP_1, SHOP_2] = [uid('22222222', '01'), uid('22222222', '02')];
const accounts = ['a1', 'a2', 'a4', 'ff', 'ee', 'd1', 'd2'].map((t) => uid('33333333', t));
const [S1, S2, S_BLOCKED, S_MISSING, INACTIVE_ACC, STAFF_ID, DRIVER_ID] = accounts as [
  string,
  string,
  string,
  string,
  string,
  string,
  string,
];
const s1OrdIds = [1, 2, 3, 4, 5, 6, 7].map((n) => uid('44444444', `0${n}`));
const SHIPPED_ID = s1OrdIds[4]!;
const INACT_DIST_ORD = s1OrdIds[1]!;
const [S2_ORD, BLOCKED_ORD, LEGACY_ORD, UNKNOWN_ORD] = [
  uid('44444444', 'b1'),
  uid('44444444', 'b2'),
  uid('44444444', 'ff'),
  uid('44444444', '99'),
];

const expectHeaders = (h: Record<string, unknown>) => {
  expect(h['cache-control']).toBe('private, no-store');
  expect(h['x-content-type-options']).toBe('nosniff');
  expect(String(h['vary'] ?? '').toLowerCase()).not.toContain('authorization');
  expect(Boolean(h['x-request-id'])).toBe(true);
};
const hit = (a: App, tok?: string, url = `/v1/app/me/orders/${SHIPPED_ID}`) =>
  a.inject({ method: 'GET', url, headers: tok ? { authorization: `Bearer ${tok}` } : {} });

describe('A32 GET /v1/app/me/orders/:id (PG16 + Redis + EdDSA)', () => {
  let pgRoles: Awaited<ReturnType<typeof startPostgresWithRoles>>;
  let redisBox: Awaited<ReturnType<typeof startRedis>>;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;
  let recPool: RecordingPool;
  let identityPool: pg.Pool;
  let redis: ReturnType<typeof createRedis>;
  let authority: RedisPgSessionAuthority;
  let key: Ed25519SigningKey;
  let jwt: EddsaAccessTokenService;
  let app: App;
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
              ($3,'shopkeeper','+989120000004','active',0,false,now()), ($4,'shopkeeper','+989120000005','active',0,false,now()),
              ($5,'shopkeeper','+989120000006','inactive',0,false,now()), ($6,'staff','+989120000007','active',0,false,now()),
              ($7,'driver','+989120000008','active',0,false,now())`,
      [S1, S2, S_BLOCKED, S_MISSING, INACTIVE_ACC, STAFF_ID, DRIVER_ID],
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
      [D1, D2_INACT],
    );
    await q(
      `INSERT INTO customers.shopkeepers (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1,$1,'09120000001','S1',$4,'active',now()), ($2,$2,'09120000002','S2',$4,'active',now()), ($3,$3,'09120000004','SB',$4,'blocked',now())`,
      [S1, S2, S_BLOCKED, D1],
    );
    await q(
      `INSERT INTO customers.shops (id, distributor_id, name, address) VALUES ($1,$3,'Stop1','T1'), ($2,$4,'Stop2','T2')`,
      [SHOP_1, SHOP_2, D1, D2_INACT],
    );

    const vals = ORDER_STATUSES.map((st, i) => [
      s1OrdIds[i],
      i === 1 ? D2_INACT : D1,
      i === 1 ? SHOP_2 : SHOP_1,
      S1,
      `S1-${i + 1}`,
      st,
      `2026-12-0${i + 1}T10:00:00.000Z`,
      i === 1 ? 'پخش بسته' : 'پخش الف',
    ]);
    await q(
      `INSERT INTO ordering.orders (id, distributor_id, shop_id, shopkeeper_id, number, status, delivery_date, delivery_slot, created_at, distributor_name, subtotal, discount, delivery_fee, total, address_label, instructions, cancel_reason)
       SELECT x.id, x.d, x.s, x.k, x.n, x.st, '2026-12-15', '10:00', x.ts, x.dn, 300000, 50000, 0, 250000, 'تهران', 'hidden-note', 'hidden-reason'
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
        D2_INACT,
        SHIPPED_ID,
        uid('66666666', '01'),
      ],
    );
    await q(
      `INSERT INTO ordering.orders (id, distributor_id, shop_id, shopkeeper_id, number, status, delivery_date, delivery_slot, created_at, distributor_name, address_label)
       VALUES ($1,$2,$3,$4,'S2-1','shipped','2026-12-15','12:00',now(),'پخش بسته','شعبه ۲'), ($5,$6,$7,$8,'SB-1','pending','2026-12-15','12:00',now(),'پخش الف','مسدود'), ($9,$6,$7,NULL,'LEGACY-1','confirmed','2026-12-15','10:00',now(),'پخش الف','قدیم')`,
      [S2_ORD, D2_INACT, SHOP_2, S2, BLOCKED_ORD, D1, SHOP_1, S_BLOCKED, LEGACY_ORD],
    );

    for (const [k, id] of [
      ['s1', S1],
      ['s2', S2],
      ['blocked', S_BLOCKED],
      ['missing', S_MISSING],
      ['inact', INACTIVE_ACC],
    ] as const) {
      tok[k] = (await seedSession(id, 'shopkeeper')).token;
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
    tok['expired'] = await expJwt.sign({
      sub: S1,
      typ: 'shopkeeper',
      sid: (await seedSession(S1, 'shopkeeper')).sid,
      sv: 0,
    });

    recPool = createRecordingPool(appPool);
    app = await buildApp({
      config: testConfig({
        DATABASE_URL_APP: pgRoles.appUrl,
        REDIS_URL: redisBox.getConnectionUrl(),
      }),
      healthChecks: [],
      verifier: jwt,
      sessionAuthority: authority,
      appDb: recPool,
    });
  }, 180_000);

  afterAll(async () => {
    await Promise.all([app?.close(), redis?.quit().catch(() => redis.disconnect())]);
    await Promise.all([appPool?.end(), identityPool?.end(), ownerPool?.end()]);
    await Promise.all([redisBox?.stop(), pgRoles?.postgres.stop()]);
  });

  it('returns 200 across all 7 statuses, upper-case own id, inactive-distributor own order, ordered items, no deliveryCode, clean GUCs', async () => {
    const expStatus = [
      'current',
      'current',
      'current',
      'current',
      'current',
      'delivered',
      'cancelled',
    ];
    const keys15 =
      'addressLabel clientStatus createdAt deliveryDate deliveryFee deliverySlot discount distributorId distributorName id items number status subtotal total'.split(
        ' ',
      );
    for (let i = 0; i < ORDER_STATUSES.length; i++) {
      recPool.resetRecords();
      const r = await hit(app, tok['s1'], `/v1/app/me/orders/${s1OrdIds[i]}`);
      expect(r.statusCode, r.body).toBe(200);
      expectHeaders(r.headers);
      assertShopkeeperGucsClean(recPool);
      const body = r.json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(keys15);
      expect([body['status'], body['clientStatus']]).toEqual([ORDER_STATUSES[i], expStatus[i]]);
      for (const bad of [
        'deliveryCode',
        'verification_code',
        'verificationCode',
        'instructions',
        'cancelReason',
        'shopkeeperId',
        'shopId',
      ]) {
        expect(Object.hasOwn(body, bad)).toBe(false);
      }
      if (ORDER_STATUSES[i] === 'shipped') {
        expect(
          (body['items'] as Array<Record<string, unknown>>).map((x) => [x['name'], x['img']]),
        ).toEqual([
          ['آب', '/img/w.png'],
          ['نوشابه', ''],
          ['چای', 'https://cdn.example.com/t.jpg'],
        ]);
      }
    }
    recPool.resetRecords();
    const upper = await hit(app, tok['s1'], `/v1/app/me/orders/${INACT_DIST_ORD.toUpperCase()}`);
    expect(upper.statusCode).toBe(200);
    expect(upper.json() as { id: string; distributorName: string }).toMatchObject({
      id: INACT_DIST_ORD,
      distributorName: 'پخش بسته',
    });
    assertShopkeeperGucsClean(recPool);
    expect(
      await findShopkeeperOrderById(ownerPool as unknown as pg.PoolClient, S1, S2_ORD),
    ).toBeNull();
  });

  it('returns byte-identical 404 across unknown/cross-owner/legacy/other-dist/malformed/blocked/missing/A31/A18/A19 (N-51-8)', async () => {
    const a18NotFound = await hit(app, tok['s1'], `/v1/app/distributors/not-a-uuid`);
    const a19NotFound = await hit(app, tok['s1'], `/v1/app/distributors/not-a-uuid/catalog`);
    const a31Blocked = await hit(app, tok['blocked'], '/v1/app/me/orders');
    expect(a18NotFound.statusCode).toBe(404);
    expect(a19NotFound.statusCode).toBe(404);
    expect(a31Blocked.statusCode).toBe(404);
    const baseline = a18NotFound.body;
    expect(JSON.parse(baseline)).toEqual({
      error: { code: 'NOT_FOUND', message: 'Resource not found' },
    });
    expect(a19NotFound.body).toBe(baseline);
    expect(a31Blocked.body).toBe(baseline);

    const probes = [
      [tok['s1'], `/v1/app/me/orders/${UNKNOWN_ORD}`],
      [tok['s1'], `/v1/app/me/orders/${S2_ORD}`],
      [tok['s1'], `/v1/app/me/orders/${LEGACY_ORD}`],
      [tok['s2'], `/v1/app/me/orders/${SHIPPED_ID}`],
      [tok['s1'], `/v1/app/me/orders/not-a-uuid`],
      [tok['blocked'], `/v1/app/me/orders/${BLOCKED_ORD}`],
      [tok['missing'], `/v1/app/me/orders/${SHIPPED_ID}`],
    ] as const;
    for (const [t, u] of probes) {
      const r = await hit(app, t, u);
      expect(r.statusCode, u).toBe(404);
      expect(r.body, u).toBe(baseline);
      expectHeaders(r.headers);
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
        const t = await appAudSigner.sign({ sub, typ, sid, sv: 0, ...(did ? { did } : {}) });
        const r = await hit(a, t);
        expect(r.statusCode).toBe(401);
        expect(r.json()).toMatchObject({ error: { code: 'TOKEN_TYPE_MISMATCH' } });
        expectHeaders(r.headers);
      }
    });

    const spoof = await hit(app, tok['s1'], `/v1/app/me/orders/${SHIPPED_ID}?shopkeeperId=${S2}`);
    expect(spoof.statusCode).toBe(400);
    expectHeaders(spoof.headers);

    const singlePool = new pg.Pool({ connectionString: pgRoles.appUrl, max: 1 });
    attachPgTeardownGuard(singlePool);
    try {
      const recSingle = createRecordingPool(singlePool);
      await tempApp({ db: recSingle }, async (a) => {
        expect((await hit(a, tok['s1'])).statusCode).toBe(200);
        assertShopkeeperGucsClean(recSingle);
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
