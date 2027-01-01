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
const ORDER = 'ab000000-0000-4000-8000-000000000003';
const DELIVERY = 'ab000000-0000-4000-8000-000000000004';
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
    await owner.query(
      `INSERT INTO ordering.orders (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at)
       VALUES ($1, $2, $3, 'ORD-RACE', 'shipped', CURRENT_DATE, '09:45', now())`,
      [ORDER, DIST, SHOP],
    );
    await owner.query(
      `INSERT INTO delivery.assignments
       (id, distributor_id, order_id, driver_id, sequence, status, assigned_at, submitted_at, updated_at)
       VALUES ($1, $2, $3, $4, 1, 'awaiting_confirmation', now(), now(), now())`,
      [DELIVERY, DIST, ORDER, DRIVER],
    );
  }, 120_000);

  afterAll(async () => {
    await Promise.all([app?.end(), identity?.end(), owner?.end()]);
    await deps?.postgres.stop();
  });

  it('serializes B10 and B69 behind a held delivery lock without losing confirmation', async () => {
    const blocker = await owner.connect();
    const store = new PgIdempotencyStore(app);
    const pools = { appDb: app, identityPool: identity };
    try {
      await blocker.query('BEGIN');
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
        .pid;
      await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `delivery:${DELIVERY}`,
      ]);
      const waitForWaiters = async (count: number) => {
        const deadline = Date.now() + 1500;
        while (Date.now() < deadline) {
          const result = await owner.query<{ n: number }>(
            `SELECT count(DISTINCT waiting.pid)::int AS n
             FROM pg_locks held JOIN pg_locks waiting
               ON waiting.locktype = held.locktype
              AND waiting.database IS NOT DISTINCT FROM held.database
              AND waiting.classid IS NOT DISTINCT FROM held.classid
              AND waiting.objid IS NOT DISTINCT FROM held.objid
              AND waiting.objsubid IS NOT DISTINCT FROM held.objsubid
             WHERE held.pid = $1 AND held.locktype = 'advisory' AND held.granted
               AND NOT waiting.granted`,
            [pid],
          );
          if ((result.rows[0]?.n ?? 0) >= count) return;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        throw new Error(`Timed out waiting for ${count} delivery-lock waiters`);
      };
      const assign = assignDriverToOrder(pools, tenant, store, {
        orderId: ORDER,
        driverId: DRIVER,
        key: 'race-assign-0123456789',
        staffId: STAFF,
        staffRole: 'distributor_admin',
        ip: null,
      });
      // Handle rejection immediately, even if a barrier fails before the result is awaited.
      const assignResult = assign.then(
        () => ({ kind: 'success' as const }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      );
      await waitForWaiters(1);
      const confirm = () =>
        decideDelivery(pools, tenant, store, {
          deliveryId: DELIVERY,
          decision: 'confirm',
          key: 'race-confirm-0123456789',
          staffId: STAFF,
          staffRole: 'distributor_admin',
          ip: null,
        });
      const confirmation = confirm();
      const confirmationResult = confirmation.then(
        (value) => ({ kind: 'success' as const, value }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      );
      await waitForWaiters(2);
      await blocker.query('COMMIT');
      const [assigned, confirmed] = await Promise.all([assignResult, confirmationResult]);
      expect(assigned).toMatchObject({ kind: 'error', error: { statusCode: 409 } });
      expect(confirmed.kind).toBe('success');
      if (confirmed.kind !== 'success') throw confirmed.error;
      expect(await confirm()).toEqual(confirmed.value);
      const state = await owner.query<{ order_status: string; delivery_status: string; n: number }>(
        `SELECT o.status AS order_status, a.status AS delivery_status,
                (SELECT count(*)::int FROM delivery.assignments WHERE order_id = o.id) AS n
         FROM ordering.orders o JOIN delivery.assignments a ON a.order_id = o.id WHERE a.id = $1`,
        [DELIVERY],
      );
      expect(state.rows).toEqual([
        { order_status: 'delivered', delivery_status: 'confirmed', n: 1 },
      ]);
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      blocker.release();
    }
  });

  it('characterizes confirmation-first contention with the real application handlers', async () => {
    const orderId = 'ab000000-0000-4000-8000-000000000007';
    const deliveryId = 'ab000000-0000-4000-8000-000000000008';
    await owner.query(
      `INSERT INTO ordering.orders (id, distributor_id, shop_id, number, status, delivery_date, delivery_slot, created_at)
       VALUES ($1, $2, $3, 'ORD-RACE-2', 'shipped', CURRENT_DATE, '09:45', now())`,
      [orderId, DIST, SHOP],
    );
    await owner.query(
      `INSERT INTO delivery.assignments
       (id, distributor_id, order_id, driver_id, sequence, status, assigned_at, submitted_at, updated_at)
       VALUES ($1, $2, $3, $4, 1, 'awaiting_confirmation', now(), now(), now())`,
      [deliveryId, DIST, orderId, DRIVER],
    );
    const blocker = await owner.connect();
    const probe = await owner.connect();
    const store = new PgIdempotencyStore(app);
    const pools = { appDb: app, identityPool: identity };
    type Outcome = { kind: 'success' } | { kind: 'error'; error: unknown };
    let confirmed: Promise<Outcome> | undefined;
    let assigned: Promise<Outcome> | undefined;
    const observe = (p: Promise<unknown>): Promise<Outcome> =>
      p.then(
        () => ({ kind: 'success' as const }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      );
    const confirm = () =>
      decideDelivery(pools, tenant, store, {
        deliveryId,
        decision: 'confirm',
        key: 'race-confirm-2-0123456789',
        staffId: STAFF,
        staffRole: 'distributor_admin',
        ip: null,
      });
    try {
      await blocker.query('BEGIN');
      const pid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!
        .pid;
      await blocker.query('SELECT id FROM delivery.assignments WHERE id = $1 FOR UPDATE', [
        deliveryId,
      ]);
      confirmed = observe(confirm());
      // B69 waits on our row lock after acquiring its delivery advisory lock.
      const deadline = Date.now() + 1200;
      let confirmationWaiting = false;
      while (Date.now() < deadline) {
        const result = await owner.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
          [pid],
        );
        if ((result.rows[0]?.n ?? 0) > 0) {
          confirmationWaiting = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(confirmationWaiting).toBe(true);
      assigned = observe(
        assignDriverToOrder(pools, tenant, store, {
          orderId,
          driverId: DRIVER,
          key: 'race-assign-2-0123456789',
          staffId: STAFF,
          staffRole: 'distributor_admin',
          ip: null,
        }),
      );
      // B10 locks the order before its assignment-row read. Confirm via a NOWAIT probe.
      let orderLocked = false;
      while (Date.now() < deadline) {
        await probe.query('BEGIN');
        try {
          await probe.query('SELECT id FROM ordering.orders WHERE id = $1 FOR UPDATE NOWAIT', [
            orderId,
          ]);
        } catch (error) {
          if (
            typeof error === 'object' &&
            error !== null &&
            'code' in error &&
            error.code === '55P03'
          ) {
            orderLocked = true;
          } else {
            throw error;
          }
        } finally {
          await probe.query('ROLLBACK');
        }
        if (orderLocked) break;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(orderLocked).toBe(true);
      await blocker.query('COMMIT');
      const [confirmation, assignment] = await Promise.all([confirmed, assigned]);
      // Current code may hit deadlock detection or the tenant lock timeout. This is
      // characterization, not an assertion that either behavior is acceptable.
      expect(assignment.kind).toBe('error');
      if (assignment.kind !== 'error') throw new Error('Unexpected assignment success');
      const transient = (error: unknown) =>
        typeof error === 'object' &&
        error !== null &&
        (('code' in error && error.code === '40P01') ||
          ('statusCode' in error && error.statusCode === 503));
      expect(
        transient(assignment.error) ||
          (confirmation.kind === 'error' && transient(confirmation.error)),
      ).toBe(true);
      if (confirmation.kind === 'error') await confirm();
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
      await Promise.all(
        [confirmed, assigned].filter((p): p is Promise<Outcome> => p !== undefined),
      );
      probe.release();
      blocker.release();
    }
  });
});
