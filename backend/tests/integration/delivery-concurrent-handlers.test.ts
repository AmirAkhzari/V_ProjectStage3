import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { assignDriverToOrder } from '../../src/modules/delivery/application/manageDeliveries.js';
import { decideDelivery } from '../../src/modules/delivery/application/decideDelivery.js';
import { PgIdempotencyStore } from '../../src/platform/http/idempotencyPg.js';
import {
  attachPgTeardownGuard,
  startPostgresWithRoles,
  type StartedPostgresRoles,
} from '../helpers/containers.js';

const DIST = 'ab000000-0000-4000-8000-000000000001';
const SHOP = 'ab000000-0000-4000-8000-000000000002';
const DRIVER = 'ab000000-0000-4000-8000-000000000005';
const STAFF = 'ab000000-0000-4000-8000-000000000006';
const tenant = { subjectType: 'staff', distributorId: DIST, isPlatform: false } as const;

describe('concurrent real delivery handlers (PG16 and real RLS)', () => {
  let deps: StartedPostgresRoles;
  let owner: pg.Pool;
  let app: pg.Pool;
  let identity: pg.Pool;

  beforeAll(async () => {
    deps = await startPostgresWithRoles();
    owner = new pg.Pool({ connectionString: deps.ownerUrl, max: 4 });
    app = new pg.Pool({ connectionString: deps.appUrl, max: 6 });
    identity = new pg.Pool({ connectionString: deps.identityUrl, max: 4 });
    for (const pool of [owner, app, identity]) attachPgTeardownGuard(pool);
    await owner.query(
      "INSERT INTO tenancy.distributors (id, name, status, created_at) VALUES ($1, 'One', 'active', now())",
      [DIST],
    );
    await owner.query(
      `INSERT INTO identity.accounts
       (id, typ, phone, username_norm, status, session_version, must_change_password, created_at)
       VALUES ($1, 'driver', '09120009990', 'race_driver', 'active', 0, false, now())`,
      [DRIVER],
    );
    await owner.query(
      "INSERT INTO identity.driver_credentials (account_id, distributor_id, password_hash) VALUES ($1, $2, 'argon2id$test$unused')",
      [DRIVER, DIST],
    );
    await owner.query(
      "INSERT INTO customers.shops (id, distributor_id, name, address) VALUES ($1, $2, 'Shop', 'Address')",
      [SHOP, DIST],
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.all([app?.end(), identity?.end(), owner?.end()]);
    await deps?.postgres.stop();
  });

  async function seed(orderId: string, deliveryId: string, number: string) {
    await owner.query(
      `INSERT INTO ordering.orders (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at)
       VALUES ($1, $2, $3, $4, 'shipped', CURRENT_DATE, '09:45', now())`,
      [orderId, DIST, SHOP, number],
    );
    await owner.query(
      `INSERT INTO delivery.assignments
       (id, distributor_id, order_id, driver_id, sequence, status, assigned_at, submitted_at, updated_at)
       VALUES ($1, $2, $3, $4, 1, 'awaiting_confirmation', now(), now(), now())`,
      [deliveryId, DIST, orderId, DRIVER],
    );
  }

  /** Wait for a real backend to block behind this process, without relying on a fixed delay. */
  async function waiterBlockedBy(pid: number): Promise<number> {
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      const result = await owner.query<{ pid: number }>(
        'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
        [pid],
      );
      if (result.rows[0]) return result.rows[0].pid;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error('Timed out waiting for a blocked transaction');
  }

  async function runInterleaving(first: 'assignment' | 'confirmation') {
    const suffix = first === 'assignment' ? '003' : '007';
    const deliverySuffix = first === 'assignment' ? '004' : '008';
    const orderId = `ab000000-0000-4000-8000-000000000${suffix}`;
    const deliveryId = `ab000000-0000-4000-8000-000000000${deliverySuffix}`;
    await seed(orderId, deliveryId, `ORD-${first}`);
    const blocker = await owner.connect();
    const store = new PgIdempotencyStore(app);
    const pools = { appDb: app, identityPool: identity };
    type Outcome = { kind: 'success'; value: unknown } | { kind: 'error'; error: unknown };
    const pending: Promise<Outcome>[] = [];
    const observe = (p: Promise<unknown>): Promise<Outcome> => {
      const result = p.then(
        (value) => ({ kind: 'success' as const, value }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      );
      pending.push(result);
      return result;
    };
    const assign = () =>
      assignDriverToOrder(pools, tenant, store, {
        orderId,
        driverId: DRIVER,
        key: `assign-${first}-0123456789`,
        staffId: STAFF,
        staffRole: 'distributor_admin',
        ip: null,
      });
    const confirm = () =>
      decideDelivery(pools, tenant, store, {
        deliveryId,
        decision: 'confirm',
        key: `confirm-${first}-0123456789`,
        staffId: STAFF,
        staffRole: 'distributor_admin',
        ip: null,
      });
    try {
      await blocker.query('BEGIN');
      const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))
        .rows[0]!.pid;
      if (first === 'assignment') {
        // B10 reaches the delivery advisory lock after taking the order and assignment locks.
        await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `delivery:${deliveryId}`,
        ]);
      } else {
        // B69 reaches the assignment UPDATE after taking the order and delivery locks.
        await blocker.query('SELECT id FROM delivery.assignments WHERE id = $1 FOR UPDATE', [
          deliveryId,
        ]);
      }
      const firstResult = observe(first === 'assignment' ? assign() : confirm());
      const firstPid = await waiterBlockedBy(blockerPid);
      const secondResult = observe(first === 'assignment' ? confirm() : assign());
      await waiterBlockedBy(firstPid);
      await blocker.query('COMMIT');
      const [firstOutcome, secondOutcome] = await Promise.all([firstResult, secondResult]);
      const assignment = first === 'assignment' ? firstOutcome : secondOutcome;
      const confirmation = first === 'confirmation' ? firstOutcome : secondOutcome;
      expect(assignment).toMatchObject({ kind: 'error', error: { statusCode: 409 } });
      expect(confirmation.kind).toBe('success');
      if (confirmation.kind !== 'success') throw confirmation.error;
      expect(await confirm()).toEqual(confirmation.value);
      const state = await owner.query<{ order_status: string; delivery_status: string; n: number }>(
        `SELECT o.status AS order_status, a.status AS delivery_status,
                (SELECT count(*)::int FROM delivery.assignments WHERE order_id = o.id) AS n
         FROM ordering.orders o JOIN delivery.assignments a ON a.order_id = o.id WHERE a.id = $1`,
        [deliveryId],
      );
      expect(state.rows).toEqual([
        { order_status: 'delivered', delivery_status: 'confirmed', n: 1 },
      ]);
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await Promise.all(pending);
      blocker.release();
    }
  }

  it('serializes B10 before B69, without losing the confirmation', () =>
    runInterleaving('assignment'));
  it('serializes B69 before B10, without deadlock or a transient timeout', () =>
    runInterleaving('confirmation'));
});
