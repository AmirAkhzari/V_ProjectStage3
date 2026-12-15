import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { withTenant, type TenantContext } from '../../src/platform/db/tenant.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const uid = (p: string, t: string) => `${p}-abcd-4000-8000-0000000000${t}`;
const [D1, D2] = [uid('11111111', '01'), uid('11111111', '02')];
const [S1, S2, S3] = [uid('a1b2c3d4', '01'), uid('a1b2c3d4', '02'), uid('a1b2c3d4', '03')];
const [L1_TOPUP, L1_ORDER, L2_REFUND, L2_ADJ] = [1, 2, 3, 4].map((n) =>
  uid('55555555', `0${n}`),
) as [string, string, string, string];
const PAY_1 = uid('66666666', '01');
const ORD_1 = uid('77777777', '01');
const ACT_1 = uid('88888888', '01');

describe('A37 wallet_accounts + wallet_ledger schema, RLS, and append-only ledger (PG16)', () => {
  let deps: StartedPostgresRoles;
  let ownerPool: pg.Pool;
  let appPool: pg.Pool;

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    ownerPool = new pg.Pool({ connectionString: deps.ownerUrl, max: 2 });
    appPool = new pg.Pool({ connectionString: deps.appUrl, max: 4 });
    [ownerPool, appPool].forEach(attachPgTeardownGuard);

    await ownerPool.query(
      `INSERT INTO tenancy.distributors (id, name, status, created_at)
       VALUES ($1, 'Dist 1', 'active', now()), ($2, 'Dist 2', 'active', now())`,
      [D1, D2],
    );
    await ownerPool.query(
      `INSERT INTO customers.shopkeepers (id, account_id, phone, name, primary_distributor_id, status, created_at)
       VALUES ($1, $1, '09120000001', 'Shop 1', $4, 'active', now()),
              ($2, $2, '09120000002', 'Shop 2', $5, 'active', now()),
              ($3, $3, '09120000003', 'Shop 3', $4, 'active', now())`,
      [S1, S2, S3, D1, D2],
    );
    await ownerPool.query(
      `INSERT INTO payment.payments (id, shopkeeper_id, kind, amount, status, provider, idempotency_key, paid_at, created_at, updated_at)
       VALUES ($1, $2, 'subscription', 8000000000, 'paid', 'mock', 'payment-seed-key-0001', now(), now(), now())`,
      [PAY_1, S1],
    );
    await ownerPool.query(
      `INSERT INTO payment.wallet_accounts (shopkeeper_id, balance, version)
       VALUES ($1, 5000000000, 2), ($2, 4000000000, 2)`,
      [S1, S2],
    );
    await ownerPool.query(
      `INSERT INTO payment.wallet_ledger
         (id, shopkeeper_id, amount, kind, idempotency_key, payment_id, order_id, note, actor_id, created_at)
       VALUES
         ($1, $5,  8000000000, 'topup',      'topup-seed-key-000001', $7, NULL, 'initial topup', NULL, now() - interval '2 minutes'),
         ($2, $5, -3000000000, 'order',      'order-seed-key-000001', NULL, $8, NULL, NULL, now() - interval '1 minute'),
         ($3, $6,  4500000000, 'refund',     'refund-seed-key-00001', NULL, NULL, 'refund note', NULL, now() - interval '2 minutes'),
         ($4, $6,  -500000000, 'adjustment', 'adjust-seed-key-00001', NULL, NULL, 'staff adj', $9, now() - interval '1 minute')`,
      [L1_TOPUP, L1_ORDER, L2_REFUND, L2_ADJ, S1, S2, PAY_1, ORD_1, ACT_1],
    );
  }, 120_000);

  afterAll(() => Promise.all([appPool?.end(), ownerPool?.end(), deps?.postgres.stop()]));

  const readAs = (ctx: TenantContext) =>
    withTenant(appPool, ctx, async (tx) => {
      const a = await tx.client.query<{ shopkeeper_id: string; balance: string }>(
        'SELECT shopkeeper_id, balance FROM payment.wallet_accounts ORDER BY shopkeeper_id',
      );
      const l = await tx.client.query<{ id: string; amount: string }>(
        'SELECT id, amount FROM payment.wallet_ledger ORDER BY created_at DESC, id DESC',
      );
      return { accounts: a.rows, ledger: l.rows };
    });

  it('isolates accounts and ledger rows per shopkeeper (with >2^31 signed amounts) and hides S3 empty state', async () => {
    expect(await readAs({ subjectType: 'shopkeeper', shopkeeperId: S1 })).toEqual({
      accounts: [{ shopkeeper_id: S1, balance: '5000000000' }],
      ledger: [
        { id: L1_ORDER, amount: '-3000000000' },
        { id: L1_TOPUP, amount: '8000000000' },
      ],
    });
    expect(await readAs({ subjectType: 'shopkeeper', shopkeeperId: S2 })).toEqual({
      accounts: [{ shopkeeper_id: S2, balance: '4000000000' }],
      ledger: [
        { id: L2_ADJ, amount: '-500000000' },
        { id: L2_REFUND, amount: '4500000000' },
      ],
    });
    expect(await readAs({ subjectType: 'shopkeeper', shopkeeperId: S3 })).toEqual({
      accounts: [],
      ledger: [],
    });

    const sums = await ownerPool.query<{ shopkeeper_id: string; balance: string; sum_amt: string }>(
      `SELECT a.shopkeeper_id, a.balance, COALESCE(SUM(l.amount), 0) AS sum_amt
       FROM payment.wallet_accounts a
       LEFT JOIN payment.wallet_ledger l ON l.shopkeeper_id = a.shopkeeper_id
       GROUP BY a.shopkeeper_id, a.balance`,
    );
    for (const row of sums.rows) expect(row.balance).toBe(row.sum_amt);
  });

  it('fails closed (0 rows, no error) for unset, empty, garbage, upper-case, fresh-NULL GUC, and non-shopkeeper contexts', async () => {
    expect((await appPool.query('SELECT shopkeeper_id FROM payment.wallet_accounts')).rows).toEqual(
      [],
    );
    expect((await appPool.query('SELECT id FROM payment.wallet_ledger')).rows).toEqual([]);

    for (const guc of ['', 'ALL', 'not-a-uuid', "' OR '1'='1", S1.toUpperCase()]) {
      const c = await appPool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT set_config($1, $2, true)', ['app.shopkeeper_id', guc]);
        expect(
          (await c.query('SELECT shopkeeper_id FROM payment.wallet_accounts')).rows,
          guc,
        ).toEqual([]);
        expect((await c.query('SELECT id FROM payment.wallet_ledger')).rows, guc).toEqual([]);
        await c.query('ROLLBACK');
      } finally {
        c.release();
      }
    }

    const fresh = new pg.Client({ connectionString: deps.appUrl });
    await fresh.connect();
    try {
      const guc = await fresh.query<{ s: string | null }>(
        "SELECT current_setting('app.shopkeeper_id', true) AS s",
      );
      expect(guc.rows[0]?.s).toBeNull();
      expect((await fresh.query('SELECT shopkeeper_id FROM payment.wallet_accounts')).rows).toEqual(
        [],
      );
      expect((await fresh.query('SELECT id FROM payment.wallet_ledger')).rows).toEqual([]);
    } finally {
      await fresh.end();
    }

    for (const ctx of [
      { subjectType: 'staff', distributorId: D1 },
      { subjectType: 'driver', driverId: uid('99999999', '01'), distributorId: D1 },
      { subjectType: 'system', isPlatform: true },
    ] satisfies TenantContext[]) {
      expect(await readAs(ctx)).toEqual({ accounts: [], ledger: [] });
    }
  });

  it('prevents pooled-connection GUC carry-over (A19B-1)', async () => {
    const c = await appPool.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT set_config($1, $2, true)', ['app.shopkeeper_id', S1]);
      expect(
        (await c.query('SELECT shopkeeper_id FROM payment.wallet_accounts')).rows,
      ).toHaveLength(1);
      expect((await c.query('SELECT id FROM payment.wallet_ledger')).rows).toHaveLength(2);
      await c.query('COMMIT');
      expect((await c.query('SELECT shopkeeper_id FROM payment.wallet_accounts')).rows).toEqual([]);
      expect((await c.query('SELECT id FROM payment.wallet_ledger')).rows).toEqual([]);
    } finally {
      c.release();
    }
  });

  it('denies app-role writes (42501), enforces append-only triggers on owner, and checks constraints', async () => {
    const ctx: TenantContext = { subjectType: 'shopkeeper', shopkeeperId: S1 };
    const appDenied = [
      `INSERT INTO payment.wallet_accounts (shopkeeper_id, balance) VALUES ('${S3}', 100)`,
      `UPDATE payment.wallet_accounts SET balance = 1 WHERE shopkeeper_id = '${S1}'`,
      `DELETE FROM payment.wallet_accounts WHERE shopkeeper_id = '${S1}'`,
      `TRUNCATE payment.wallet_accounts`,
      `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), '${S1}', 100, 'topup', 'denied-app-write-0001')`,
      `UPDATE payment.wallet_ledger SET amount = 1 WHERE id = '${L1_TOPUP}'`,
      `DELETE FROM payment.wallet_ledger WHERE id = '${L1_TOPUP}'`,
      `TRUNCATE payment.wallet_ledger`,
    ];
    for (const sql of appDenied) {
      await expect(withTenant(appPool, ctx, (tx) => tx.client.query(sql))).rejects.toMatchObject({
        code: '42501',
        message: expect.stringMatching(/permission denied for table/),
      });
    }

    for (const ownerTrig of [
      `UPDATE payment.wallet_ledger SET amount = 1 WHERE id = '${L1_TOPUP}'`,
      `DELETE FROM payment.wallet_ledger WHERE id = '${L1_TOPUP}'`,
      `TRUNCATE payment.wallet_ledger`,
    ]) {
      await expect(ownerPool.query(ownerTrig)).rejects.toThrow(/append-only/);
    }

    const checks: Array<[string, unknown[], string]> = [
      [
        `INSERT INTO payment.wallet_accounts (shopkeeper_id, balance) VALUES ($1, -1)`,
        [S3],
        '23514',
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, 0, 'topup', 'valid-key-length-001')`,
        [S1],
        '23514',
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, 100, 'bad_kind', 'valid-key-length-002')`,
        [S1],
        '23514',
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, 100, 'topup', 'short')`,
        [S1],
        '23514',
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, 100, 'topup', 'topup-seed-key-000001')`,
        [S1],
        '23505',
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, 100, 'topup', 'missing-account-00001')`,
        [S3],
        '23503',
      ],
      [`DELETE FROM customers.shopkeepers WHERE id = $1`, [S1], '23503'],
    ];
    for (const [sql, params, code] of checks) {
      await expect(ownerPool.query(sql, params)).rejects.toMatchObject({ code });
    }
  });

  it('locks catalog constraints, nullability, defaults, indexes, comments, NULL key, and X22 delete block (AR-53-1)', async () => {
    const { rows: constraints } = await ownerPool.query<{
      tbl: string;
      conname: string;
      contype: string;
      def: string;
      confdeltype: string;
    }>(
      `SELECT conrelid::regclass::text AS tbl, conname, contype, pg_get_constraintdef(oid) AS def, confdeltype
       FROM pg_constraint
       WHERE conrelid IN ('payment.wallet_accounts'::regclass, 'payment.wallet_ledger'::regclass)
       ORDER BY 1, 2`,
    );
    expect(constraints).toEqual([
      {
        tbl: 'payment.wallet_accounts',
        conname: 'wallet_accounts_balance_check',
        contype: 'c',
        def: 'CHECK ((balance >= 0))',
        confdeltype: ' ',
      },
      {
        tbl: 'payment.wallet_accounts',
        conname: 'wallet_accounts_balance_safe_check',
        contype: 'c',
        def: "CHECK (((balance >= '-9007199254740991'::bigint) AND (balance <= '9007199254740991'::bigint)))",
        confdeltype: ' ',
      },
      {
        tbl: 'payment.wallet_accounts',
        conname: 'wallet_accounts_pkey',
        contype: 'p',
        def: 'PRIMARY KEY (shopkeeper_id)',
        confdeltype: ' ',
      },
      {
        tbl: 'payment.wallet_accounts',
        conname: 'wallet_accounts_shopkeeper_id_fkey',
        contype: 'f',
        def: 'FOREIGN KEY (shopkeeper_id) REFERENCES customers.shopkeepers(id)',
        confdeltype: 'a',
      },
      {
        tbl: 'payment.wallet_accounts',
        conname: 'wallet_accounts_version_check',
        contype: 'c',
        def: 'CHECK ((version >= 0))',
        confdeltype: ' ',
      },
      {
        tbl: 'payment.wallet_ledger',
        conname: 'wallet_ledger_amount_check',
        contype: 'c',
        def: 'CHECK ((amount <> 0))',
        confdeltype: ' ',
      },
      {
        tbl: 'payment.wallet_ledger',
        conname: 'wallet_ledger_amount_safe_check',
        contype: 'c',
        def: "CHECK (((amount >= '-9007199254740991'::bigint) AND (amount <= '9007199254740991'::bigint)))",
        confdeltype: ' ',
      },
      {
        tbl: 'payment.wallet_ledger',
        conname: 'wallet_ledger_amount_sign_check',
        contype: 'c',
        def: "CHECK ((((kind = ANY (ARRAY['topup'::text, 'refund'::text])) AND (amount > 0)) OR ((kind = 'order'::text) AND (amount < 0)) OR ((kind = 'adjustment'::text) AND (amount <> 0))))",
        confdeltype: ' ',
      },
      {
        tbl: 'payment.wallet_ledger',
        conname: 'wallet_ledger_idempotency_key_check',
        contype: 'c',
        def: 'CHECK (((length(idempotency_key) >= 16) AND (length(idempotency_key) <= 128)))',
        confdeltype: ' ',
      },
      {
        tbl: 'payment.wallet_ledger',
        conname: 'wallet_ledger_idempotency_key_key',
        contype: 'u',
        def: 'UNIQUE (idempotency_key)',
        confdeltype: ' ',
      },
      {
        tbl: 'payment.wallet_ledger',
        conname: 'wallet_ledger_kind_check',
        contype: 'c',
        def: "CHECK ((kind = ANY (ARRAY['topup'::text, 'order'::text, 'adjustment'::text, 'refund'::text])))",
        confdeltype: ' ',
      },
      {
        tbl: 'payment.wallet_ledger',
        conname: 'wallet_ledger_payment_id_fkey',
        contype: 'f',
        def: 'FOREIGN KEY (payment_id) REFERENCES payment.payments(id)',
        confdeltype: 'a',
      },
      {
        tbl: 'payment.wallet_ledger',
        conname: 'wallet_ledger_pkey',
        contype: 'p',
        def: 'PRIMARY KEY (id)',
        confdeltype: ' ',
      },
      {
        tbl: 'payment.wallet_ledger',
        conname: 'wallet_ledger_shopkeeper_id_fkey',
        contype: 'f',
        def: 'FOREIGN KEY (shopkeeper_id) REFERENCES payment.wallet_accounts(shopkeeper_id)',
        confdeltype: 'a',
      },
    ]);
    for (const c of constraints.filter((r) => r.contype === 'f')) expect(c.confdeltype).toBe('a');

    const { rows: columns } = await ownerPool.query<{
      table_name: string;
      column_name: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `SELECT table_name, column_name, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'payment' AND table_name IN ('wallet_accounts', 'wallet_ledger')
       ORDER BY table_name, ordinal_position`,
    );
    expect(columns).toEqual([
      {
        table_name: 'wallet_accounts',
        column_name: 'shopkeeper_id',
        is_nullable: 'NO',
        column_default: null,
      },
      {
        table_name: 'wallet_accounts',
        column_name: 'balance',
        is_nullable: 'NO',
        column_default: '0',
      },
      {
        table_name: 'wallet_accounts',
        column_name: 'version',
        is_nullable: 'NO',
        column_default: '0',
      },
      {
        table_name: 'wallet_accounts',
        column_name: 'created_at',
        is_nullable: 'NO',
        column_default: 'now()',
      },
      {
        table_name: 'wallet_accounts',
        column_name: 'updated_at',
        is_nullable: 'NO',
        column_default: 'now()',
      },
      { table_name: 'wallet_ledger', column_name: 'id', is_nullable: 'NO', column_default: null },
      {
        table_name: 'wallet_ledger',
        column_name: 'shopkeeper_id',
        is_nullable: 'NO',
        column_default: null,
      },
      {
        table_name: 'wallet_ledger',
        column_name: 'amount',
        is_nullable: 'NO',
        column_default: null,
      },
      { table_name: 'wallet_ledger', column_name: 'kind', is_nullable: 'NO', column_default: null },
      {
        table_name: 'wallet_ledger',
        column_name: 'idempotency_key',
        is_nullable: 'NO',
        column_default: null,
      },
      {
        table_name: 'wallet_ledger',
        column_name: 'payment_id',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        table_name: 'wallet_ledger',
        column_name: 'order_id',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        table_name: 'wallet_ledger',
        column_name: 'note',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        table_name: 'wallet_ledger',
        column_name: 'actor_id',
        is_nullable: 'YES',
        column_default: null,
      },
      {
        table_name: 'wallet_ledger',
        column_name: 'created_at',
        is_nullable: 'NO',
        column_default: 'now()',
      },
    ]);

    const { rows: indexes } = await ownerPool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'payment' AND tablename IN ('wallet_accounts', 'wallet_ledger')
       ORDER BY indexname`,
    );
    expect(indexes).toEqual([
      {
        indexname: 'wallet_accounts_pkey',
        indexdef:
          'CREATE UNIQUE INDEX wallet_accounts_pkey ON payment.wallet_accounts USING btree (shopkeeper_id)',
      },
      {
        indexname: 'wallet_ledger_idempotency_key_key',
        indexdef:
          'CREATE UNIQUE INDEX wallet_ledger_idempotency_key_key ON payment.wallet_ledger USING btree (idempotency_key)',
      },
      {
        indexname: 'wallet_ledger_pkey',
        indexdef:
          'CREATE UNIQUE INDEX wallet_ledger_pkey ON payment.wallet_ledger USING btree (id)',
      },
      {
        indexname: 'wallet_ledger_shopkeeper_created_idx',
        indexdef:
          'CREATE INDEX wallet_ledger_shopkeeper_created_idx ON payment.wallet_ledger USING btree (shopkeeper_id, created_at DESC, id DESC)',
      },
    ]);

    const { rows: comments } = await ownerPool.query<{ bal: string | null; amt: string | null }>(
      `SELECT
         col_description('payment.wallet_accounts'::regclass, (SELECT attnum FROM pg_attribute WHERE attrelid = 'payment.wallet_accounts'::regclass AND attname = 'balance')) AS bal,
         col_description('payment.wallet_ledger'::regclass, (SELECT attnum FROM pg_attribute WHERE attrelid = 'payment.wallet_ledger'::regclass AND attname = 'amount')) AS amt`,
    );
    expect(comments[0]).toEqual({
      bal: 'Whole Toman (DL-04), never negative; cache of the sum of wallet_ledger.amount.',
      amt: 'Whole Toman (DL-04), signed: credit positive, debit negative.',
    });

    await expect(
      ownerPool.query(
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key)
         VALUES (gen_random_uuid(), $1, 100, 'topup', NULL)`,
        [S1],
      ),
    ).rejects.toMatchObject({ code: '23502' });

    const orphanShop = uid('a1b2c3d4', '99');
    const cx = await ownerPool.connect();
    try {
      await cx.query('BEGIN');
      await cx.query(
        `INSERT INTO customers.shopkeepers (id, account_id, phone, name, primary_distributor_id, status, created_at)
         VALUES ($1, $1, '09120000099', 'Shop X22', $2, 'active', now())`,
        [orphanShop, D1],
      );
      await cx.query(`INSERT INTO payment.wallet_accounts (shopkeeper_id) VALUES ($1)`, [
        orphanShop,
      ]);
      await expect(
        cx.query(`DELETE FROM customers.shopkeepers WHERE id = $1`, [orphanShop]),
      ).rejects.toMatchObject({ code: '23503' });
      await cx.query('ROLLBACK');
    } finally {
      await cx.query('ROLLBACK').catch(() => undefined);
      cx.release();
    }
  });

  it('enforces role privilege matrix (A-53-1), sign rules (A-53-4), and safe-integer bounds (A-53-3)', async () => {
    const { rows: roles } = await ownerPool.query<{ rolname: string }>(
      `SELECT rolname FROM pg_roles WHERE rolname IN ('vproject_app', 'vproject_worker', 'vproject_identity') ORDER BY rolname`,
    );
    expect(roles.map((r) => r.rolname)).toEqual([
      'vproject_app',
      'vproject_identity',
      'vproject_worker',
    ]);

    const tables = ['payment.wallet_accounts', 'payment.wallet_ledger'] as const;
    const privs = [
      'SELECT',
      'INSERT',
      'UPDATE',
      'DELETE',
      'TRUNCATE',
      'REFERENCES',
      'TRIGGER',
    ] as const;
    for (const tbl of tables) {
      for (const priv of privs) {
        const { rows } = await ownerPool.query<{ ok: boolean }>(
          `SELECT has_table_privilege('vproject_app', $1, $2) AS ok`,
          [tbl, priv],
        );
        expect(rows[0]?.ok, `vproject_app ${tbl} ${priv}`).toBe(priv === 'SELECT');
      }
      for (const cPriv of ['INSERT', 'UPDATE'] as const) {
        const { rows } = await ownerPool.query<{ ok: boolean }>(
          `SELECT has_any_column_privilege('vproject_app', $1, $2) AS ok`,
          [tbl, cPriv],
        );
        expect(rows[0]?.ok, `vproject_app col ${tbl} ${cPriv}`).toBe(false);
      }
      for (const role of ['vproject_worker', 'vproject_identity', 'public'] as const) {
        for (const priv of privs) {
          const { rows } = await ownerPool.query<{ ok: boolean }>(
            `SELECT has_table_privilege($1, $2, $3) AS ok`,
            [role, tbl, priv],
          );
          expect(rows[0]?.ok, `${role} ${tbl} ${priv}`).toBe(false);
        }
        for (const cPriv of ['SELECT', 'INSERT', 'UPDATE'] as const) {
          const { rows } = await ownerPool.query<{ ok: boolean }>(
            `SELECT has_any_column_privilege($1, $2, $3) AS ok`,
            [role, tbl, cPriv],
          );
          expect(rows[0]?.ok, `${role} col ${tbl} ${cPriv}`).toBe(false);
        }
      }
    }

    for (const [kind, amt, key] of [
      ['topup', '-1', 'sign-reject-topup-01'],
      ['refund', '-1', 'sign-reject-refund-1'],
      ['order', '1', 'sign-reject-order-01'],
    ] as const) {
      await expect(
        ownerPool.query(
          `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key)
           VALUES (gen_random_uuid(), $1, $2::bigint, $3, $4)`,
          [S1, amt, kind, key],
        ),
      ).rejects.toMatchObject({ code: '23514' });
    }

    for (const [sql, params] of [
      [
        `INSERT INTO payment.wallet_accounts (shopkeeper_id, balance) VALUES ($1, '9007199254740992'::bigint)`,
        [S3],
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, '9007199254740992'::bigint, 'topup', 'safe-max-topup-00001')`,
        [S1],
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, '-9007199254740992'::bigint, 'adjustment', 'safe-min-adj-0000001')`,
        [S1],
      ],
      [
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key) VALUES (gen_random_uuid(), $1, '-9223372036854775808'::bigint, 'adjustment', 'safe-int64-min-00001')`,
        [S1],
      ],
    ] as Array<[string, unknown[]]>) {
      await expect(ownerPool.query(sql, params)).rejects.toMatchObject({ code: '23514' });
    }

    const cb = await ownerPool.connect();
    try {
      await cb.query('BEGIN');
      await cb.query(
        `INSERT INTO payment.wallet_ledger (id, shopkeeper_id, amount, kind, idempotency_key)
         VALUES (gen_random_uuid(), $1, '1'::bigint, 'adjustment', 'sign-adj-pos-0000001'),
                (gen_random_uuid(), $1, '-1'::bigint, 'adjustment', 'sign-adj-neg-0000001'),
                (gen_random_uuid(), $1, '9007199254740991'::bigint, 'topup', 'safe-max-ok-00000001')`,
        [S1],
      );
      await cb.query(
        `INSERT INTO payment.wallet_accounts (shopkeeper_id, balance) VALUES ($1, '9007199254740991'::bigint)`,
        [S3],
      );
      await cb.query('ROLLBACK');
    } finally {
      await cb.query('ROLLBACK').catch(() => undefined);
      cb.release();
    }
  });

  it('locks pg_policies, FORCE RLS, and append-only pg_trigger contract', async () => {
    const { rows: policies } = await ownerPool.query<{
      policyname: string;
      permissive: string;
      cmd: string;
      qual: string;
    }>(
      `SELECT policyname, permissive, cmd, qual FROM pg_policies
       WHERE schemaname = 'payment' AND policyname IN ('wallet_accounts_shopkeeper_read', 'wallet_ledger_shopkeeper_read')
       ORDER BY policyname`,
    );
    expect(policies).toHaveLength(2);
    for (const p of policies) {
      expect(p.permissive).toBe('PERMISSIVE');
      expect(p.cmd).toBe('SELECT');
      expect(p.qual).toContain("current_setting('app.shopkeeper_id'::text, true) IS DISTINCT FROM");
      expect(p.qual).toContain('shopkeeper_id IS NOT NULL');
      expect(p.qual).not.toMatch(/current_setting\([^)]+\)::uuid|is_platform|distributor_id/i);
    }

    const { rows: triggers } = await ownerPool.query<{ tgname: string }>(
      `SELECT t.tgname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'payment' AND c.relname = 'wallet_ledger' AND NOT t.tgisinternal
       ORDER BY t.tgname`,
    );
    expect(triggers.map((t) => t.tgname)).toEqual([
      'wallet_ledger_no_truncate',
      'wallet_ledger_no_update_delete',
    ]);

    const { rows: rlsRows } = await ownerPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'payment' AND c.relname IN ('wallet_accounts', 'wallet_ledger')
       ORDER BY c.relname`,
    );
    expect(rlsRows).toEqual([
      { relname: 'wallet_accounts', relrowsecurity: true, relforcerowsecurity: true },
      { relname: 'wallet_ledger', relrowsecurity: true, relforcerowsecurity: true },
    ]);
  });
});
