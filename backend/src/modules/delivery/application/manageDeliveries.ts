import { createHash, randomInt, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import type { IdempotencyStore } from '../../../platform/http/idempotency.js';
import { createIdentityDriverApi } from '../../identity/api.js';
import {
  createOrderingApi,
  type AdminOrderDeliverySummary,
  type AdminOrderView,
} from '../../ordering/api.js';
import { resolveDriverNames, toAdminDelivery, type AdminDeliveryView } from './adminDelivery.js';
import { parseRejectionReason } from './decideDelivery.js';
import {
  findAdminDeliveryRow,
  isDeliveryId,
  type AdminDeliveryPools,
} from './listAdminDeliveries.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASSIGNABLE_ORDER_STATUSES = new Set(['confirmed', 'packing', 'shipped']);
const ROUTE_MAX = 500;

const notFound = () => new AppError('NOT_FOUND', 404, 'Resource not found');
const validationFailed = () =>
  new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
const reuse = () =>
  new AppError('IDEMPOTENCY_KEY_REUSE', 422, 'Idempotency key was reused with a different body');
const inProgress = (retryAfter: number) =>
  new AppError('IDEMPOTENCY_IN_PROGRESS', 409, 'Request with this key is in progress', {
    retryAfter,
  });
const invalidTransition = (message = 'Order or delivery is not in a valid state') =>
  new AppError('INVALID_TRANSITION', 409, message);
const awaitingConfirmation = () =>
  new AppError(
    'DELIVERY_AWAITING_CONFIRMATION',
    409,
    'Delivery is awaiting confirmation and must be confirmed or rejected first',
  );
const deliveryNotActive = () => new AppError('DELIVERY_NOT_ACTIVE', 409, 'Delivery is not active');
const driverInactive = () => new AppError('driver_inactive', 409, 'Driver is inactive');
const unavailable = () =>
  new AppError('SERVICE_UNAVAILABLE', 503, 'Service temporarily unavailable', { retryAfter: 5 });

export function generateDeliveryCode(): string {
  return String(randomInt(100000, 1000000));
}

export function parseAssignDriverBody(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw validationFailed();
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'driverId') throw validationFailed();
  const raw = (body as { driverId?: unknown }).driverId;
  if (raw === null) return null;
  if (typeof raw !== 'string' || !UUID.test(raw)) throw validationFailed();
  return raw.toLowerCase();
}

export function parseReorderRouteBody(body: unknown): string[] {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw validationFailed();
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'deliveryIds') throw validationFailed();
  const raw = (body as { deliveryIds?: unknown }).deliveryIds;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > ROUTE_MAX) throw validationFailed();
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !UUID.test(item)) throw validationFailed();
    const id = item.toLowerCase();
    if (seen.has(id)) throw validationFailed();
    seen.add(id);
    normalized.push(id);
  }
  return normalized;
}

function hashPayload(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

interface SummaryRow {
  id: string;
  driver_id: string;
  status: string;
  sequence: number;
  submitted_at: Date | null;
  confirmed_at: Date | null;
  rejection_reason: string | null;
}

export interface OrderDeliverySummaryRow {
  id: string;
  driverId: string;
  status: string;
  sequence: number;
  submittedAt: string | null;
  confirmedAt: string | null;
  rejectionReason: string | null;
}

function toSummaryRow(row: SummaryRow): OrderDeliverySummaryRow {
  return {
    id: row.id,
    driverId: row.driver_id,
    status: row.status,
    sequence: row.sequence,
    submittedAt: row.submitted_at?.toISOString() ?? null,
    confirmedAt: row.confirmed_at?.toISOString() ?? null,
    rejectionReason: row.rejection_reason,
  };
}

export async function getOrderDeliverySummaryRow(
  client: pg.PoolClient,
  input: { orderId: string },
): Promise<OrderDeliverySummaryRow | null> {
  const found = await client.query<SummaryRow>(
    `SELECT id, driver_id, status, sequence, submitted_at, confirmed_at, rejection_reason
       FROM delivery.assignments
      WHERE order_id = $1
      ORDER BY (status IN ('assigned', 'awaiting_confirmation')) DESC,
               assigned_at DESC,
               id DESC
      LIMIT 1`,
    [input.orderId],
  );
  const row = found.rows[0];
  return row ? toSummaryRow(row) : null;
}

export async function getOrderDeliverySummaryRows(
  client: pg.PoolClient,
  input: { orderIds: readonly string[] },
): Promise<Map<string, OrderDeliverySummaryRow>> {
  const result = new Map<string, OrderDeliverySummaryRow>();
  if (input.orderIds.length === 0) return result;
  const found = await client.query<SummaryRow & { order_id: string }>(
    `SELECT DISTINCT ON (order_id)
            order_id, id, driver_id, status, sequence, submitted_at, confirmed_at, rejection_reason
       FROM delivery.assignments
      WHERE order_id = ANY($1::uuid[])
      ORDER BY order_id,
               (status IN ('assigned', 'awaiting_confirmation')) DESC,
               assigned_at DESC,
               id DESC`,
    [input.orderIds],
  );
  for (const row of found.rows) {
    result.set(row.order_id, toSummaryRow(row));
  }
  return result;
}

export async function resolveSummaryDriverName(
  identityPool: pg.Pool | undefined,
  tenant: TenantContext,
  summary: OrderDeliverySummaryRow | null,
): Promise<AdminOrderDeliverySummary | null> {
  if (!summary) return null;
  const names = await resolveDriverNames(identityPool, tenant, [summary.driverId]);
  return {
    ...summary,
    driverName: names.get(summary.driverId) ?? '',
  };
}

export async function resolveDeliveryDriverNames(
  identityPool: pg.Pool | undefined,
  tenant: TenantContext,
  summaries: readonly OrderDeliverySummaryRow[],
): Promise<Map<string, string>> {
  if (summaries.length === 0) return new Map();
  return resolveDriverNames(identityPool, tenant, [...new Set(summaries.map((s) => s.driverId))]);
}

export async function hasActiveDelivery(
  client: pg.PoolClient,
  input: { orderId: string },
): Promise<boolean> {
  const found = await client.query<{ active: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM delivery.assignments
        WHERE order_id = $1 AND status IN ('assigned', 'awaiting_confirmation')
     ) AS active`,
    [input.orderId],
  );
  return found.rows[0]?.active === true;
}

export async function closeActiveDeliveryForOrderCancel(
  client: pg.PoolClient,
  input: { orderId: string; staffId: string; staffRole: string },
): Promise<string | null> {
  const found = await client.query<{ id: string }>(
    `SELECT id
       FROM delivery.assignments
      WHERE order_id = $1 AND status IN ('assigned', 'awaiting_confirmation')
      FOR UPDATE`,
    [input.orderId],
  );
  const active = found.rows[0];
  if (!active) return null;
  await client.query(
    `UPDATE delivery.assignments
        SET status = 'cancelled',
            closed_reason = 'order_cancelled',
            cancelled_at = now(),
            cancelled_by = $2::uuid,
            cancelled_by_name = $3,
            updated_at = now()
      WHERE id = $1`,
    [active.id, input.staffId, input.staffRole],
  );
  await client.query('SELECT delivery.revoke_verification_code($1::uuid)', [active.id]);
  return active.id;
}

export async function ensureVerificationCodeOnOrderShipped(
  client: pg.PoolClient,
  input: { orderId: string },
): Promise<void> {
  const found = await client.query<{ id: string }>(
    `SELECT id
       FROM delivery.assignments
      WHERE order_id = $1 AND status = 'assigned'
      FOR UPDATE`,
    [input.orderId],
  );
  const active = found.rows[0];
  if (!active) return;
  await client.query('SELECT delivery.ensure_verification_code($1::uuid, $2::text)', [
    active.id,
    generateDeliveryCode(),
  ]);
}

export async function assignDriverToOrder(
  pools: AdminDeliveryPools,
  tenant: TenantContext,
  idempotency: IdempotencyStore,
  input: {
    orderId: string;
    driverId: string | null;
    key: string;
    staffId: string;
    staffRole: string;
    ip: string | null;
  },
): Promise<AdminOrderView> {
  if (!UUID.test(input.orderId)) throw notFound();
  if (!pools.identityPool) throw unavailable();
  const orderId = input.orderId.toLowerCase();
  const driverId = input.driverId?.toLowerCase() ?? null;
  const orderingApi = createOrderingApi();

  const preCheck = await withTenant(pools.appDb, tenant, async ({ client }) =>
    orderingApi.readAdminOrderView(client, { orderId, delivery: null }),
  );
  if (!preCheck) throw notFound();

  const scope = `B10:${orderId}`;
  const hash = hashPayload({ orderId, driverId });
  const claim = await withTenant(pools.appDb, tenant, (tx) =>
    idempotency.claim(scope, input.staffId, input.key, hash, tx.client),
  );
  if (claim.status === 'completed') {
    if (claim.record.requestHash !== hash) throw reuse();
    return claim.record.response as AdminOrderView;
  }
  if (claim.status === 'in_progress') throw inProgress(claim.retryAfter);

  let targetDriverName = '';
  if (driverId !== null) {
    const driver = await createIdentityDriverApi({ identityPool: pools.identityPool }).getDriver(
      { subjectType: 'staff', distributorId: preCheck.distributorId, isPlatform: false },
      driverId,
    );
    if (!driver) {
      await withTenant(pools.appDb, tenant, (tx) =>
        idempotency.abandon(scope, input.staffId, input.key, tx.client),
      ).catch(() => {});
      throw notFound();
    }
    if (!driver.active) {
      await withTenant(pools.appDb, tenant, (tx) =>
        idempotency.abandon(scope, input.staffId, input.key, tx.client),
      ).catch(() => {});
      throw driverInactive();
    }
    targetDriverName = driver.name;
  }

  try {
    return await withTenant(pools.appDb, tenant, async ({ client }) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `order:${orderId}`,
      ]);
      const order = await orderingApi.findOrderForAssignment(client, { orderId });
      if (!order) throw notFound();
      if (!ASSIGNABLE_ORDER_STATUSES.has(order.status)) {
        throw invalidTransition('Order status does not allow driver assignment');
      }

      const activeRes = await client.query<{ id: string; driver_id: string; status: string }>(
        `SELECT id, driver_id, status
           FROM delivery.assignments
          WHERE order_id = $1 AND status IN ('assigned', 'awaiting_confirmation')
          FOR UPDATE`,
        [orderId],
      );
      const active = activeRes.rows[0];
      if (active) {
        // Lock order -> delivery consistently with B81/B69/B70/C8 before re-checking awaiting status.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `delivery:${active.id}`,
        ]);
        const latestActive = await client.query<{ id: string; driver_id: string; status: string }>(
          `SELECT id, driver_id, status
             FROM delivery.assignments
            WHERE id = $1 AND status IN ('assigned', 'awaiting_confirmation')
            FOR UPDATE`,
          [active.id],
        );
        const latest = latestActive.rows[0];
        if (latest) {
          active.status = latest.status;
          active.driver_id = latest.driver_id;
        }
      }
      if (active?.status === 'awaiting_confirmation') throw awaitingConfirmation();

      if (driverId === null) {
        if (!active) throw deliveryNotActive();
        await client.query(
          `UPDATE delivery.assignments
              SET status = 'cancelled',
                  closed_reason = 'unassigned',
                  cancelled_at = now(),
                  cancelled_by = $2::uuid,
                  cancelled_by_name = $3,
                  updated_at = now()
            WHERE id = $1`,
          [active.id, input.staffId, input.staffRole],
        );
        await client.query('SELECT delivery.revoke_verification_code($1::uuid)', [active.id]);
        await client.query(
          `INSERT INTO platform.audit_log (
             id, at, actor_type, actor_id, actor_name, distributor_id,
             action, entity, entity_id, data, ip
           ) VALUES ($1, now(), 'staff', $2, $3, $4, 'delivery_unassigned', 'delivery', $5, $6, $7)`,
          [
            randomUUID(),
            input.staffId,
            input.staffRole,
            order.distributorId,
            active.id,
            JSON.stringify({
              deliveryId: active.id,
              orderId,
              driverId: active.driver_id,
              role: input.staffRole,
            }),
            input.ip,
          ],
        );
      } else if (!active || active.driver_id !== driverId) {
        if (active) {
          await client.query(
            `UPDATE delivery.assignments
                SET status = 'cancelled',
                    closed_reason = 'reassigned',
                    cancelled_at = now(),
                    cancelled_by = $2::uuid,
                    cancelled_by_name = $3,
                    updated_at = now()
              WHERE id = $1`,
            [active.id, input.staffId, input.staffRole],
          );
          await client.query('SELECT delivery.revoke_verification_code($1::uuid)', [active.id]);
        }
        const seqRes = await client.query<{ max_seq: number }>(
          `SELECT COALESCE(max(d.sequence), 0)::int AS max_seq
             FROM delivery.assignments d
             JOIN ordering.orders o ON o.id = d.order_id
            WHERE d.driver_id = $1
              AND o.delivery_date = GREATEST($2::date, CURRENT_DATE)
              AND d.status <> 'cancelled'`,
          [driverId, order.deliveryDate],
        );
        const sequence = (seqRes.rows[0]?.max_seq ?? 0) + 1;
        const newAssignmentId = randomUUID();
        await client.query(
          `INSERT INTO delivery.assignments (
             id, distributor_id, order_id, driver_id, sequence, status,
             assigned_at, assigned_by, assigned_by_name, updated_at
           ) VALUES ($1, $2, $3, $4, $5, 'assigned', now(), $6::uuid, $7, now())`,
          [
            newAssignmentId,
            order.distributorId,
            orderId,
            driverId,
            sequence,
            input.staffId,
            input.staffRole,
          ],
        );
        if (order.status === 'shipped') {
          await client.query('SELECT delivery.ensure_verification_code($1::uuid, $2::text)', [
            newAssignmentId,
            generateDeliveryCode(),
          ]);
        }
        await client.query(
          `INSERT INTO platform.audit_log (
             id, at, actor_type, actor_id, actor_name, distributor_id,
             action, entity, entity_id, data, ip
           ) VALUES ($1, now(), 'staff', $2, $3, $4, $5, 'delivery', $6, $7, $8)`,
          [
            randomUUID(),
            input.staffId,
            input.staffRole,
            order.distributorId,
            active ? 'delivery_reassigned' : 'delivery_assigned',
            newAssignmentId,
            JSON.stringify({
              deliveryId: newAssignmentId,
              orderId,
              driverId,
              ...(active
                ? { previousDeliveryId: active.id, previousDriverId: active.driver_id }
                : {}),
              role: input.staffRole,
            }),
            input.ip,
          ],
        );
      }

      const summaryRow = await getOrderDeliverySummaryRow(client, { orderId });
      const deliverySummary: AdminOrderDeliverySummary | null = summaryRow
        ? {
            ...summaryRow,
            driverName:
              summaryRow.driverId === driverId && targetDriverName
                ? targetDriverName
                : ((
                    await resolveDriverNames(pools.identityPool, tenant, [summaryRow.driverId])
                  ).get(summaryRow.driverId) ?? ''),
          }
        : null;
      const view = await orderingApi.readAdminOrderView(client, {
        orderId,
        delivery: deliverySummary,
      });
      if (!view) throw notFound();

      await idempotency.complete(
        scope,
        input.staffId,
        input.key,
        { requestHash: hash, statusCode: 200, response: view },
        client,
      );
      return view;
    });
  } catch (error) {
    await withTenant(pools.appDb, tenant, (tx) =>
      idempotency.abandon(scope, input.staffId, input.key, tx.client),
    ).catch(() => {});
    throw error;
  }
}

export async function reorderDriverRoute(
  pools: AdminDeliveryPools,
  tenant: TenantContext,
  input: {
    driverId: string;
    deliveryIds: readonly string[];
    staffId: string;
    staffRole: string;
    ip: string | null;
  },
): Promise<{ deliveryIds: readonly string[] }> {
  if (!UUID.test(input.driverId)) throw notFound();
  if (!pools.identityPool) throw unavailable();
  const driverId = input.driverId.toLowerCase();

  const driver = await createIdentityDriverApi({ identityPool: pools.identityPool }).getDriver(
    tenant,
    driverId,
  );
  if (!driver) throw notFound();

  await withTenant(pools.appDb, tenant, async ({ client }) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
      `driver-route:${driverId}`,
    ]);
    const current = await client.query<{ id: string }>(
      `SELECT d.id
         FROM delivery.assignments d
         JOIN ordering.orders o ON o.id = d.order_id
        WHERE d.driver_id = $1
          AND o.delivery_date = CURRENT_DATE
          AND d.status <> 'cancelled'`,
      [driverId],
    );
    const currentSet = new Set(current.rows.map((r) => r.id));
    if (
      currentSet.size === 0 ||
      currentSet.size !== input.deliveryIds.length ||
      input.deliveryIds.some((id) => !currentSet.has(id))
    ) {
      throw validationFailed();
    }
    for (let idx = 0; idx < input.deliveryIds.length; idx += 1) {
      await client.query(
        `UPDATE delivery.assignments
            SET sequence = $2, updated_at = now()
          WHERE id = $1 AND driver_id = $3`,
        [input.deliveryIds[idx], idx + 1, driverId],
      );
    }
    await client.query(
      `INSERT INTO platform.audit_log (
         id, at, actor_type, actor_id, actor_name, distributor_id,
         action, entity, entity_id, data, ip
       ) VALUES ($1, now(), 'staff', $2, $3, $4, 'driver_route_reordered', 'account', $5, $6, $7)`,
      [
        randomUUID(),
        input.staffId,
        input.staffRole,
        driver.distributorId,
        driverId,
        JSON.stringify({ driverId, deliveryIds: input.deliveryIds, role: input.staffRole }),
        input.ip,
      ],
    );
  });

  return { deliveryIds: input.deliveryIds };
}

export async function dispatchDriverRoute(
  pools: AdminDeliveryPools,
  tenant: TenantContext,
  idempotency: IdempotencyStore,
  input: {
    driverId: string;
    key: string;
    staffId: string;
    staffRole: string;
    ip: string | null;
  },
): Promise<{ shipped: number }> {
  if (!UUID.test(input.driverId)) throw notFound();
  if (!pools.identityPool) throw unavailable();
  const driverId = input.driverId.toLowerCase();

  const driver = await createIdentityDriverApi({ identityPool: pools.identityPool }).getDriver(
    tenant,
    driverId,
  );
  if (!driver) throw notFound();

  const scope = `B67:${driverId}`;
  const hash = hashPayload({ driverId });
  const claim = await withTenant(pools.appDb, tenant, (tx) =>
    idempotency.claim(scope, input.staffId, input.key, hash, tx.client),
  );
  if (claim.status === 'completed') {
    if (claim.record.requestHash !== hash) throw reuse();
    return claim.record.response as { shipped: number };
  }
  if (claim.status === 'in_progress') throw inProgress(claim.retryAfter);

  const orderingApi = createOrderingApi();
  try {
    return await withTenant(pools.appDb, tenant, async ({ client }) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `driver-dispatch:${driverId}`,
      ]);
      const ready = await client.query<{ assignment_id: string; order_id: string }>(
        `SELECT d.id AS assignment_id, o.id AS order_id
           FROM delivery.assignments d
           JOIN ordering.orders o ON o.id = d.order_id
          WHERE d.driver_id = $1
            AND d.status = 'assigned'
            AND o.status = 'packing'
          ORDER BY o.id ASC
          FOR UPDATE OF d, o`,
        [driverId],
      );
      if (ready.rows.length === 0) {
        throw invalidTransition('No packing orders ready to dispatch on this driver route');
      }
      let shipped = 0;
      const orderIds: string[] = [];
      for (const row of ready.rows) {
        const moved = await orderingApi.markOrderShipped(client, { orderId: row.order_id });
        if (!moved) continue;
        await client.query('SELECT delivery.ensure_verification_code($1::uuid, $2::text)', [
          row.assignment_id,
          generateDeliveryCode(),
        ]);
        shipped += 1;
        orderIds.push(row.order_id);
      }
      if (shipped === 0) {
        throw invalidTransition('No packing orders ready to dispatch on this driver route');
      }

      await client.query(
        `INSERT INTO platform.audit_log (
           id, at, actor_type, actor_id, actor_name, distributor_id,
           action, entity, entity_id, data, ip
         ) VALUES ($1, now(), 'staff', $2, $3, $4, 'driver_route_dispatched', 'account', $5, $6, $7)`,
        [
          randomUUID(),
          input.staffId,
          input.staffRole,
          driver.distributorId,
          driverId,
          JSON.stringify({ driverId, shipped, orderIds, role: input.staffRole }),
          input.ip,
        ],
      );

      const response = { shipped };
      await idempotency.complete(
        scope,
        input.staffId,
        input.key,
        { requestHash: hash, statusCode: 200, response },
        client,
      );
      return response;
    });
  } catch (error) {
    await withTenant(pools.appDb, tenant, (tx) =>
      idempotency.abandon(scope, input.staffId, input.key, tx.client),
    ).catch(() => {});
    throw error;
  }
}

export async function cancelAdminDelivery(
  pools: AdminDeliveryPools,
  tenant: TenantContext,
  idempotency: IdempotencyStore,
  input: {
    deliveryId: string;
    body: unknown;
    key: string;
    staffId: string;
    staffRole: string;
    ip: string | null;
  },
): Promise<AdminDeliveryView> {
  const reason = parseRejectionReason(input.body);
  if (!isDeliveryId(input.deliveryId)) throw notFound();
  const id = input.deliveryId.toLowerCase();

  const current = await withTenant(pools.appDb, tenant, ({ client }) =>
    findAdminDeliveryRow(client, id),
  );
  if (!current) throw notFound();

  const names = await resolveDriverNames(pools.identityPool, tenant, [current.driver_id]);
  const scope = `B81:${id}`;
  const hash = hashPayload({ deliveryId: id, reason });
  const claim = await withTenant(pools.appDb, tenant, (tx) =>
    idempotency.claim(scope, input.staffId, input.key, hash, tx.client),
  );
  if (claim.status === 'completed') {
    if (claim.record.requestHash !== hash) throw reuse();
    return claim.record.response as AdminDeliveryView;
  }
  if (claim.status === 'in_progress') throw inProgress(claim.retryAfter);

  try {
    return await withTenant(pools.appDb, tenant, async ({ client }) => {
      // DL-45 D6: lock order -> delivery.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `order:${current.order_id}`,
      ]);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `delivery:${id}`,
      ]);

      const row = await findAdminDeliveryRow(client, id);
      if (!row) throw notFound();
      if (row.status !== 'assigned' && row.status !== 'awaiting_confirmation') {
        throw deliveryNotActive();
      }
      const statusBefore = row.status;

      const updated = await client.query(
        `UPDATE delivery.assignments
            SET status = 'cancelled',
                closed_reason = 'admin_cancelled',
                cancelled_at = now(),
                cancelled_by = $2::uuid,
                cancelled_by_name = $3,
                cancel_reason = $4,
                updated_at = now()
          WHERE id = $1 AND status IN ('assigned', 'awaiting_confirmation')
          RETURNING id`,
        [id, input.staffId, input.staffRole, reason],
      );
      if (updated.rowCount !== 1) throw deliveryNotActive();

      await client.query('SELECT delivery.revoke_verification_code($1::uuid)', [id]);

      const fresh = await findAdminDeliveryRow(client, id);
      if (!fresh) throw notFound();
      const view = toAdminDelivery(fresh, names);

      await client.query(
        `INSERT INTO platform.audit_log (
           id, at, actor_type, actor_id, actor_name, distributor_id,
           action, entity, entity_id, data, ip
         ) VALUES ($1, now(), 'staff', $2, $3, $4, 'delivery_cancelled', 'delivery', $5, $6, $7)`,
        [
          randomUUID(),
          input.staffId,
          input.staffRole,
          tenant.distributorId ?? row.distributor_id,
          id,
          JSON.stringify({
            deliveryId: id,
            orderId: row.order_id,
            orderNumber: row.order_number,
            driverId: row.driver_id,
            statusBefore,
            statusAfter: view.status,
            closedReason: view.closedReason,
            reason,
            role: input.staffRole,
          }),
          input.ip,
        ],
      );

      await idempotency.complete(
        scope,
        input.staffId,
        input.key,
        { requestHash: hash, statusCode: 200, response: view },
        client,
      );
      return view;
    });
  } catch (error) {
    await withTenant(pools.appDb, tenant, (tx) =>
      idempotency.abandon(scope, input.staffId, input.key, tx.client),
    ).catch(() => {});
    throw error;
  }
}
