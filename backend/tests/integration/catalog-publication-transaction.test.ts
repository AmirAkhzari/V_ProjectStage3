import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { AccessClaims } from '../../src/platform/auth/jwt.js';
import type { SessionSnapshot } from '../../src/platform/auth/sessionAuthority.js';
import { withTenant } from '../../src/platform/db/tenant.js';
import { PUBLICATION_PERMISSION } from '../../src/modules/catalog/application/publicationAccess.js';
import {
  executePublicationCommand as executeRaw,
  type PublicationTransaction,
} from '../../src/modules/catalog/application/publicationCommand.js';
import { pgPublicationTransaction } from '../../src/modules/catalog/infra/repositories/pgPublicationTransaction.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

let keyNumber = 0;
function executePublicationCommand(
  ...args: [
    Parameters<typeof executeRaw>[0],
    Parameters<typeof executeRaw>[1],
    Parameters<typeof executeRaw>[2],
  ]
) {
  return executeRaw(...args, `integration-publication-key-${++keyNumber}`);
}

const d1 = '02000000-0000-4000-8000-000000000001';
const d2 = '02000000-0000-4000-8000-000000000002';
const category = '04000000-0000-4000-8000-000000000001';
const product = (n: number) => `03000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const claims: AccessClaims = { sub: 'staff-one', typ: 'staff', sid: 'sid-one', sv: 1 };
const session: SessionSnapshot = {
  sid: 'sid-one',
  accountId: 'staff-one',
  typ: 'staff',
  familyId: 'family',
  sessionVersion: 1,
  accountStatus: 'active',
  revokedAt: null,
  distributorId: d1,
  staffRole: 'distributor_admin',
  permissions: [PUBLICATION_PERMISSION],
  mustChangePassword: false,
};
const principal = { claims, session, scopeHeader: undefined };
const request = (n: number) => ({
  action: 'publish',
  distributorId: d1,
  productId: product(n),
  productRevision: 1,
  stockRevision: 1,
  offerRevision: null,
});

describe('PostgreSQL publication adapter (unmounted, test-only policies)', () => {
  let roles: StartedPostgresRoles;
  let owner: pg.Pool;
  let app: pg.Pool;
  beforeAll(async () => {
    roles = await startPostgresWithRoles();
    owner = new pg.Pool({ connectionString: roles.ownerUrl });
    app = new pg.Pool({ connectionString: roles.appUrl, max: 4 });
    attachPgTeardownGuard(owner);
    attachPgTeardownGuard(app);
    await owner.query(
      "INSERT INTO tenancy.distributors (id,name,status,created_at) VALUES ($1,'One','active',now()),($2,'Two','active',now())",
      [d1, d2],
    );
    await owner.query("INSERT INTO catalog.categories (id,name) VALUES ($1,'Drinks')", [category]);
    for (let n = 1; n <= 13; n++) {
      const dist = n === 8 ? d2 : d1;
      await owner.query(
        `INSERT INTO catalog.products (id,owner_distributor_id,name,brand,sku,category,sub_category,size,image_url,price,original,units_per_case,min_order_qty)
        VALUES ($1,$2,'Tea','Brand',$3,'Drinks','Tea','1kg','/tea.png',1000,1500,12,1)`,
        [product(n), dist, `SKU${n}`],
      );
      await owner.query(
        'INSERT INTO catalog.stock_drafts (distributor_id,product_id,available,cartons_left,price_override) VALUES ($1,$2,true,5,1200)',
        [dist, product(n)],
      );
    }
    // Production migrations intentionally give app no registry/offer write access.
    await expect(app.query('SELECT * FROM catalog.managed_offers')).rejects.toMatchObject({
      code: '42501',
    });
    const defaultPort = pgPublicationTransaction(app, {
      subjectType: 'staff',
      distributorId: d1,
      isPlatform: false,
    });
    await expect(
      executePublicationCommand(defaultPort, principal, request(1)),
    ).rejects.toMatchObject({ code: '42501' });
    // Test-only permissive policies/grants exercise SQL; they are NOT suitable for production.
    await owner.query(`CREATE POLICY test_publication_offers ON catalog.distributor_products FOR ALL TO vproject_app
      USING (current_setting('app.subject_type',true) = 'staff' AND current_setting('app.distributor_id',true) = distributor_id::text)
      WITH CHECK (current_setting('app.subject_type',true) = 'staff' AND current_setting('app.distributor_id',true) = distributor_id::text);
      CREATE POLICY test_publication_managed ON catalog.managed_offers FOR ALL TO vproject_app
      USING (current_setting('app.subject_type',true) = 'staff' AND current_setting('app.distributor_id',true) = distributor_id::text)
      WITH CHECK (current_setting('app.subject_type',true) = 'staff' AND current_setting('app.distributor_id',true) = distributor_id::text);
      CREATE POLICY test_publication_replay ON platform.idempotency_keys FOR ALL TO vproject_app
      USING (current_setting('app.subject_type',true) = 'staff' AND scope = 'CATPUB:' || current_setting('app.distributor_id',true) AND subject_id = current_setting('app.subject_id',true))
      WITH CHECK (current_setting('app.subject_type',true) = 'staff' AND scope = 'CATPUB:' || current_setting('app.distributor_id',true) AND subject_id = current_setting('app.subject_id',true));
      GRANT SELECT, INSERT, UPDATE ON catalog.distributor_products, catalog.managed_offers TO vproject_app;
      GRANT UPDATE ON catalog.categories, catalog.products, catalog.stock_drafts TO vproject_app`);
  }, 120_000);
  afterAll(async () => {
    await Promise.all([owner?.end(), app?.end()]);
    await roles?.postgres.stop();
  });
  const port = () =>
    pgPublicationTransaction(app, { subjectType: 'staff', distributorId: d1, isPlatform: false });
  it('creates, explicitly updates, hides, and republishes a stable offer with audit', async () => {
    const initial = await executePublicationCommand(port(), principal, request(1));
    const row = (
      await owner.query(
        'SELECT is_published, price_per_case::int AS price, stock_in_cases FROM catalog.distributor_products WHERE id=$1',
        [initial.offerId],
      )
    ).rows[0];
    expect(row).toEqual({ is_published: true, price: 1200, stock_in_cases: 5 });
    const visible = await withTenant(
      app,
      {
        subjectType: 'shopkeeper',
        shopkeeperId: '09999999-0000-4000-8000-000000000001',
        catalogScope: 'primary',
        primaryDistributorId: d1,
      },
      async ({ client }) =>
        (
          await client.query('SELECT id::text FROM catalog.distributor_products WHERE id = $1', [
            initial.offerId,
          ])
        ).rows,
    );
    expect(visible).toEqual([{ id: initial.offerId }]);
    await owner.query('UPDATE catalog.products SET price=1100, revision=2 WHERE id=$1', [
      product(1),
    ]);
    expect(
      (
        await owner.query(
          'SELECT price_per_case::int AS price FROM catalog.distributor_products WHERE id=$1',
          [initial.offerId],
        )
      ).rows[0].price,
    ).toBe(1200);
    await expect(executePublicationCommand(port(), principal, request(1))).rejects.toMatchObject({
      statusCode: 409,
    });
    const updated = await executePublicationCommand(port(), principal, {
      ...request(1),
      productRevision: 2,
      offerRevision: 1,
    });
    expect(updated.offerId).toBe(initial.offerId);
    expect(
      (
        await owner.query('SELECT revision FROM catalog.managed_offers WHERE offer_id=$1', [
          initial.offerId,
        ])
      ).rows[0].revision,
    ).toBe(2);
    await executePublicationCommand(port(), principal, {
      action: 'unpublish',
      distributorId: d1,
      productId: product(1),
      offerRevision: 2,
    });
    const hidden = await withTenant(
      app,
      {
        subjectType: 'shopkeeper',
        shopkeeperId: '09999999-0000-4000-8000-000000000001',
        catalogScope: 'primary',
        primaryDistributorId: d1,
      },
      async ({ client }) =>
        (
          await client.query('SELECT id FROM catalog.distributor_products WHERE id=$1', [
            initial.offerId,
          ])
        ).rows,
    );
    expect(hidden).toEqual([]);
    expect(
      (
        await executePublicationCommand(port(), principal, {
          ...request(1),
          productRevision: 2,
          offerRevision: 3,
        })
      ).offerId,
    ).toBe(initial.offerId);
    expect(
      (
        await owner.query(
          'SELECT action FROM platform.audit_log WHERE entity_id=$1 ORDER BY at,id',
          [initial.offerId],
        )
      ).rows.map((v) => v.action),
    ).toEqual([
      'catalog_offer_published',
      'catalog_offer_published',
      'catalog_offer_unpublished',
      'catalog_offer_published',
    ]);
  });
  it('blocks existing hidden legacy offers rather than adopting or overwriting them', async () => {
    const existing = '05000000-0000-4000-8000-000000000002';
    await owner.query(
      "INSERT INTO catalog.distributor_products (id,distributor_id,product_id,name,price_per_case,is_published) VALUES ($1,$2,$3,'Legacy',777,false)",
      [existing, d1, product(2)],
    );
    await expect(executePublicationCommand(port(), principal, request(2))).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(
      (
        await owner.query(
          'SELECT name,price_per_case::int AS price,is_published FROM catalog.distributor_products WHERE id=$1',
          [existing],
        )
      ).rows[0],
    ).toEqual({ name: 'Legacy', price: 777, is_published: false });
    expect(
      (
        await owner.query(
          'SELECT * FROM catalog.managed_offers WHERE distributor_id=$1 AND product_id=$2',
          [d1, product(2)],
        )
      ).rows,
    ).toEqual([]);
  });
  it('serializes concurrent initial publication, without duplicate offers', async () => {
    const results = await Promise.allSettled([
      executePublicationCommand(port(), principal, request(3)),
      executePublicationCommand(port(), principal, request(3)),
    ]);
    expect(results.filter((v) => v.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((v) => v.status === 'rejected')).toMatchObject({
      status: 'rejected',
      reason: { statusCode: 409 },
    });
    expect(
      (
        await owner.query(
          'SELECT count(*)::int AS n FROM catalog.distributor_products WHERE distributor_id=$1 AND product_id=$2',
          [d1, product(3)],
        )
      ).rows[0].n,
    ).toBe(1);
  });
  it('rolls back offer and mapping if audit insertion fails', async () => {
    await owner.query('REVOKE INSERT ON platform.audit_log FROM vproject_app');
    try {
      await expect(executePublicationCommand(port(), principal, request(4))).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await owner.query('GRANT INSERT ON platform.audit_log TO vproject_app');
    }
    expect(
      (
        await owner.query(
          'SELECT id FROM catalog.distributor_products WHERE distributor_id=$1 AND product_id=$2',
          [d1, product(4)],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await owner.query(
          'SELECT offer_id FROM catalog.managed_offers WHERE distributor_id=$1 AND product_id=$2',
          [d1, product(4)],
        )
      ).rows,
    ).toEqual([]);
  });
  it('rejects foreign scope, missing capability and a superuser pool', async () => {
    await expect(
      executePublicationCommand(port(), principal, { ...request(8), distributorId: d2 }),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      executePublicationCommand(
        port(),
        { ...principal, session: { ...session, permissions: ['stock.manage'] } },
        request(5),
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(executePublicationCommand(port(), principal, request(8))).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(
      executePublicationCommand(
        pgPublicationTransaction(owner, {
          subjectType: 'staff',
          distributorId: d1,
          isPlatform: false,
        }),
        principal,
        request(5),
      ),
    ).rejects.toThrow(/superuser/);
    expect(
      (
        await owner.query('SELECT id FROM catalog.distributor_products WHERE product_id=$1', [
          product(8),
        ])
      ).rows,
    ).toEqual([]);
  });
  it('rechecks conflicts after an already-running legacy writer commits', async () => {
    const legacy = '05000000-0000-4000-8000-000000000006';
    const writer = await owner.connect();
    try {
      await writer.query('BEGIN');
      await writer.query(
        "INSERT INTO catalog.distributor_products (id,distributor_id,product_id,name,price_per_case,is_published) VALUES ($1,$2,$3,'Legacy writer',777,false)",
        [legacy, d1, product(6)],
      );
      const pending = executePublicationCommand(port(), principal, request(6));
      await writer.query('COMMIT');
      await expect(pending).rejects.toMatchObject({ statusCode: 409 });
      expect(
        (
          await owner.query(
            'SELECT id::text FROM catalog.distributor_products WHERE distributor_id=$1 AND product_id=$2',
            [d1, product(6)],
          )
        ).rows,
      ).toEqual([{ id: legacy }]);
    } finally {
      await writer.query('ROLLBACK').catch(() => {});
      writer.release();
    }
  });
  it('keeps another distributor’s offer hidden under the scoped test policy', async () => {
    const foreign = '05000000-0000-4000-8000-000000000008';
    await owner.query(
      "INSERT INTO catalog.distributor_products (id,distributor_id,product_id,name,price_per_case,is_published) VALUES ($1,$2,$3,'Foreign',777,true)",
      [foreign, d2, product(8)],
    );
    const staffRows = await withTenant(
      app,
      { subjectType: 'staff', distributorId: d1, isPlatform: false },
      async ({ client }) =>
        (await client.query('SELECT id FROM catalog.distributor_products WHERE id=$1', [foreign]))
          .rows,
    );
    expect(staffRows).toEqual([]);
    const shopRows = await withTenant(
      app,
      {
        subjectType: 'shopkeeper',
        shopkeeperId: '09999999-0000-4000-8000-000000000001',
        catalogScope: 'primary',
        primaryDistributorId: d1,
      },
      async ({ client }) =>
        (await client.query('SELECT id FROM catalog.distributor_products WHERE id=$1', [foreign]))
          .rows,
    );
    expect(shopRows).toEqual([]);
  });
  it('invalidates an escaped transaction adapter after its callback completes', async () => {
    let escaped: PublicationTransaction | undefined;
    await port().transaction(d1, async (tx) => {
      escaped = tx;
    });
    expect(escaped).toBeDefined();
    await expect(escaped!.loadForUpdate(d1, product(7))).rejects.toThrow(
      'Publication transaction has ended',
    );
    expect(
      (
        await owner.query('SELECT id FROM catalog.distributor_products WHERE product_id=$1', [
          product(7),
        ])
      ).rows,
    ).toEqual([]);
  });
  it('times out safely on an incompatible lock, releases resources, and permits a later retry', async () => {
    const blocker = await owner.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('LOCK TABLE catalog.categories IN ACCESS EXCLUSIVE MODE');
      await expect(executePublicationCommand(port(), principal, request(7))).rejects.toMatchObject({
        statusCode: 503,
      });
      await blocker.query('ROLLBACK');
      expect(
        (
          await owner.query('SELECT id FROM catalog.distributor_products WHERE product_id=$1', [
            product(7),
          ])
        ).rows,
      ).toEqual([]);
      const result = await executePublicationCommand(port(), principal, request(7));
      expect(result.status).toBe('published');
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      blocker.release();
    }
  });
  it('does not duplicate a successful write on an unkeyed retry, but does not replay the response', async () => {
    const first = await executePublicationCommand(port(), principal, request(5));
    await expect(executePublicationCommand(port(), principal, request(5))).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(
      (
        await owner.query(
          'SELECT id::text FROM catalog.distributor_products WHERE distributor_id=$1 AND product_id=$2',
          [d1, product(5)],
        )
      ).rows,
    ).toEqual([{ id: first.offerId }]);
    expect(
      (
        await owner.query(
          "SELECT count(*)::int AS n FROM platform.audit_log WHERE entity_id=$1 AND action='catalog_offer_published'",
          [first.offerId],
        )
      ).rows[0].n,
    ).toBe(1);
  });
  it('replays the same committed response without a second write and rejects changed request or revoked permission', async () => {
    const key = 'replay-publication-key-0009';
    const first = await executeRaw(port(), principal, request(9), key);
    expect(await executeRaw(port(), principal, request(9), key)).toEqual(first);
    await expect(
      executeRaw(port(), principal, { ...request(9), stockRevision: 2 }, key),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSE', statusCode: 422 });
    await expect(
      executeRaw(
        port(),
        { ...principal, session: { ...session, permissions: [] } },
        request(9),
        key,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(
      (
        await owner.query(
          'SELECT count(*)::int AS n FROM catalog.distributor_products WHERE distributor_id=$1 AND product_id=$2',
          [d1, product(9)],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await owner.query(
          "SELECT count(*)::int AS n FROM platform.audit_log WHERE entity_id=$1 AND action='catalog_offer_published'",
          [first.offerId],
        )
      ).rows[0].n,
    ).toBe(1);
    const subjectRows = await withTenant(
      app,
      { subjectType: 'staff', distributorId: d1, isPlatform: false },
      async ({ client }) => {
        await client.query("SELECT set_config('app.subject_id','other-staff',true)");
        return (
          await client.query(
            'SELECT key FROM platform.idempotency_keys WHERE scope=$1 AND key=$2',
            [`CATPUB:${d1}`, key],
          )
        ).rows;
      },
    );
    expect(subjectRows).toEqual([]);
    const tenantRows = await withTenant(
      app,
      { subjectType: 'staff', distributorId: d2, isPlatform: false },
      async ({ client }) => {
        await client.query("SELECT set_config('app.subject_id',$1,true)", [claims.sub]);
        return (
          await client.query(
            'SELECT key FROM platform.idempotency_keys WHERE scope=$1 AND key=$2',
            [`CATPUB:${d1}`, key],
          )
        ).rows;
      },
    );
    expect(tenantRows).toEqual([]);
  });
  it('serializes concurrent requests using the same key and returns the same offer', async () => {
    const key = 'concurrent-publication-key-0010';
    const [first, second] = await Promise.all([
      executeRaw(port(), principal, request(10), key),
      executeRaw(port(), principal, request(10), key),
    ]);
    expect(second).toEqual(first);
    expect(
      (
        await owner.query(
          'SELECT count(*)::int AS n FROM catalog.distributor_products WHERE distributor_id=$1 AND product_id=$2',
          [d1, product(10)],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await owner.query('SELECT count(*)::int AS n FROM platform.audit_log WHERE entity_id=$1', [
          first.offerId,
        ])
      ).rows[0].n,
    ).toBe(1);
  });
  it('rolls back the replay reservation with a failed audit, allowing the same key to succeed', async () => {
    const key = 'rollback-publication-key-0011';
    await owner.query('REVOKE INSERT ON platform.audit_log FROM vproject_app');
    try {
      await expect(executeRaw(port(), principal, request(11), key)).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await owner.query('GRANT INSERT ON platform.audit_log TO vproject_app');
    }
    expect(
      (
        await owner.query('SELECT key FROM platform.idempotency_keys WHERE scope=$1 AND key=$2', [
          `CATPUB:${d1}`,
          key,
        ])
      ).rows,
    ).toEqual([]);
    expect(
      (
        await owner.query('SELECT id FROM catalog.distributor_products WHERE product_id=$1', [
          product(11),
        ])
      ).rows,
    ).toEqual([]);
    expect((await executeRaw(port(), principal, request(11), key)).status).toBe('published');
  });
  it('fails closed if a committed replay row is incomplete or malformed', async () => {
    const key = 'incomplete-publication-key-0012';
    const body = request(12);
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    await owner.query(
      'INSERT INTO platform.idempotency_keys (scope,subject_id,key,request_hash,created_at) VALUES ($1,$2,$3,$4,now())',
      [`CATPUB:${d1}`, claims.sub, key, hash],
    );
    await expect(executeRaw(port(), principal, body, key)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_IN_PROGRESS',
      statusCode: 409,
    });
    await owner.query(
      "UPDATE platform.idempotency_keys SET status_code=200, response='{}'::jsonb WHERE scope=$1 AND subject_id=$2 AND key=$3",
      [`CATPUB:${d1}`, claims.sub, key],
    );
    await expect(executeRaw(port(), principal, body, key)).rejects.toMatchObject({
      code: 'INTERNAL',
      statusCode: 500,
    });
    await owner.query(
      'UPDATE platform.idempotency_keys SET response=$4::jsonb WHERE scope=$1 AND subject_id=$2 AND key=$3',
      [
        `CATPUB:${d1}`,
        claims.sub,
        key,
        JSON.stringify({ offerId: category, status: 'unpublished' }),
      ],
    );
    await expect(executeRaw(port(), principal, body, key)).rejects.toMatchObject({
      code: 'INTERNAL',
      statusCode: 500,
    });
    expect(
      (
        await owner.query('SELECT id FROM catalog.distributor_products WHERE product_id=$1', [
          product(12),
        ])
      ).rows,
    ).toEqual([]);
  });
  it('rolls back offer, audit, and reservation when completing the replay record fails', async () => {
    const key = 'completion-failure-key-0013';
    await owner.query('REVOKE UPDATE ON platform.idempotency_keys FROM vproject_app');
    try {
      await expect(executeRaw(port(), principal, request(13), key)).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await owner.query('GRANT UPDATE ON platform.idempotency_keys TO vproject_app');
    }
    expect(
      (
        await owner.query(
          'SELECT id FROM catalog.distributor_products WHERE distributor_id=$1 AND product_id=$2',
          [d1, product(13)],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await owner.query(
          'SELECT offer_id FROM catalog.managed_offers WHERE distributor_id=$1 AND product_id=$2',
          [d1, product(13)],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await owner.query(
          'SELECT key FROM platform.idempotency_keys WHERE scope=$1 AND subject_id=$2 AND key=$3',
          [`CATPUB:${d1}`, claims.sub, key],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await owner.query(
          "SELECT id FROM platform.audit_log WHERE action='catalog_offer_published' AND data->>'productId'=$1",
          [product(13)],
        )
      ).rows,
    ).toEqual([]);
    expect((await executeRaw(port(), principal, request(13), key)).status).toBe('published');
  });
  it('documents that the current publication locks block unrelated tenant writes but permit reads', async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const held = port().transaction(d1, async () => {
      enter();
      await gate;
    });
    const observer = await owner.connect();
    try {
      await Promise.race([
        entered,
        held.then(() => {
          throw new Error('Lock holder exited unexpectedly');
        }),
      ]);
      expect(
        (await observer.query('SELECT id FROM catalog.products WHERE id=$1', [product(8)]))
          .rowCount,
      ).toBe(1);
      const writes: Array<[string, unknown[]]> = [
        ['UPDATE catalog.products SET name=$1 WHERE id=$2', ['Blocked product', product(8)]],
        [
          'UPDATE catalog.stock_drafts SET cartons_left=99 WHERE distributor_id=$1 AND product_id=$2',
          [d2, product(8)],
        ],
        ['UPDATE catalog.categories SET name=$1 WHERE id=$2', ['Blocked category', category]],
        [
          'INSERT INTO catalog.distributor_products (id,distributor_id,product_id,name,price_per_case) VALUES ($1,$2,$3,$4,$5)',
          ['05000000-0000-4000-8000-000000000099', d2, product(8), 'Blocked offer', 1000],
        ],
      ];
      for (const [sql, params] of writes) {
        await observer.query('BEGIN');
        await observer.query("SET LOCAL lock_timeout = '200ms'");
        await expect(observer.query(sql, params)).rejects.toMatchObject({ code: '55P03' });
        await observer.query('ROLLBACK');
      }
    } finally {
      await observer.query('ROLLBACK').catch(() => {});
      observer.release();
      release();
      await held;
    }
  });
  it('does not allow a scoped app session to update another tenant through test-only grants', async () => {
    await withTenant(
      app,
      { subjectType: 'staff', distributorId: d1, isPlatform: false },
      async ({ client }) => {
        expect(
          (
            await client.query('UPDATE catalog.products SET name=$1 WHERE id=$2', [
              'Forbidden',
              product(8),
            ])
          ).rowCount,
        ).toBe(0);
        expect(
          (
            await client.query(
              'UPDATE catalog.stock_drafts SET cartons_left=99 WHERE distributor_id=$1 AND product_id=$2',
              [d2, product(8)],
            )
          ).rowCount,
        ).toBe(0);
        expect(
          (
            await client.query(
              'UPDATE catalog.distributor_products SET name=$1 WHERE distributor_id=$2 AND product_id=$3',
              ['Forbidden', d2, product(8)],
            )
          ).rowCount,
        ).toBe(0);
        expect(
          (
            await client.query('UPDATE catalog.categories SET name=$1 WHERE id=$2', [
              'Forbidden',
              category,
            ])
          ).rowCount,
        ).toBe(0);
      },
    );
    expect(
      (await owner.query('SELECT name FROM catalog.products WHERE id=$1', [product(8)])).rows[0]
        .name,
    ).toBe('Tea');
    expect(
      (
        await owner.query(
          'SELECT cartons_left FROM catalog.stock_drafts WHERE distributor_id=$1 AND product_id=$2',
          [d2, product(8)],
        )
      ).rows[0].cartons_left,
    ).toBe(5);
  });
});
