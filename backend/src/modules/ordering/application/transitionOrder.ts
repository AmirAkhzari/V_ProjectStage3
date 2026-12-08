import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import type { IdempotencyStore } from '../../../platform/http/idempotency.js';
import { createDeliveryApi } from '../../delivery/api.js';
import { readAdminOrderView, type AdminOrderView } from './adminOrder.js';

export type OrderTargetStatus = 'confirmed' | 'packing' | 'shipped' | 'delivered' | 'cancelled';

export const ORDER_TRANSITION_TARGETS = [
  'confirmed',
  'packing',
  'shipped',
  'delivered',
  'cancelled',
] as const;

const FORWARD_FROM: Record<Exclude<OrderTargetStatus, 'cancelled'>, string> = {
  confirmed: 'pending',
  packing: 'confirmed',
  shipped: 'packing',
  delivered: 'shipped',
};

const CANCELLABLE_STATUSES = new Set(['pending', 'confirmed', 'packing']);
const NOTE_MIN = 3;
const NOTE_MAX = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const notFound = () => new AppError('NOT_FOUND', 404, 'Resource not found');
const validationFailed = () =>
  new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
const reasonRequired = () => new AppError('REASON_REQUIRED', 422, 'Note is required');
const reasonTooLong = () =>
  new AppError('REASON_TOO_LONG', 422, 'Note is too long', { max: NOTE_MAX });
const reuse = () =>
  new AppError('IDEMPOTENCY_KEY_REUSE', 422, 'Idempotency key was reused with a different body');
const inProgress = (retryAfter: number) =>
  new AppError('IDEMPOTENCY_IN_PROGRESS', 409, 'Request with this key is in progress', {
    retryAfter,
  });
const invalidTransition = () =>
  new AppError('INVALID_TRANSITION', 409, 'Order transition is not allowed');
const notCancellable = () =>
  new AppError('ORDER_NOT_CANCELLABLE', 409, 'Shipped orders cannot be cancelled');
const activeDeliveryExists = () =>
  new AppError(
    'ACTIVE_DELIVERY_EXISTS',
    409,
    'Order has an active driver delivery and must be confirmed via delivery verification',
  );

export interface ParsedOrderTransitionBody {
  status: OrderTargetStatus;
  note?: string;
}

export function parseOrderTransitionBody(body: unknown): ParsedOrderTransitionBody {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw validationFailed();
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.some((k) => k !== 'status' && k !== 'note')) throw validationFailed();

  const rawStatus = record['status'];
  if (
    typeof rawStatus !== 'string' ||
    !(ORDER_TRANSITION_TARGETS as readonly string[]).includes(rawStatus)
  ) {
    throw validationFailed();
  }
  const status = rawStatus as OrderTargetStatus;
  const requiresNote = status === 'cancelled' || status === 'delivered';

  let note: string | undefined;
  const rawNote = record['note'];
  if (rawNote !== undefined && rawNote !== null) {
    if (typeof rawNote !== 'string') throw validationFailed();
    const trimmed = rawNote.trim();
    const points = Array.from(trimmed);
    if (points.length > NOTE_MAX) throw reasonTooLong();
    if (/\p{Cc}/u.test(trimmed)) throw validationFailed();
    if (requiresNote && points.length < NOTE_MIN) throw reasonRequired();
    if (points.length > 0) note = trimmed;
  } else if (requiresNote) {
    throw reasonRequired();
  }

  return { status, ...(note !== undefined ? { note } : {}) };
}

export function requiredPermissionForOrderTransition(target: OrderTargetStatus): string {
  if (target === 'cancelled') return 'orders.cancel';
  if (target === 'delivered') return 'orders.deliver_manual';
  return 'orders.update';
}

function requestHash(orderId: string, body: ParsedOrderTransitionBody): string {
  return createHash('sha256')
    .update(JSON.stringify({ orderId, status: body.status, note: body.note ?? null }))
    .digest('hex');
}

export interface TransitionOrderPools {
  appDb: pg.Pool;
  identityPool?: pg.Pool;
}

export async function transitionOrder(
  pools: TransitionOrderPools,
  tenant: TenantContext,
  idempotency: IdempotencyStore,
  input: {
    orderId: string;
    target: OrderTargetStatus;
    note?: string;
    key: string;
    staffId: string;
    staffRole: string;
    ip: string | null;
  },
): Promise<AdminOrderView> {
  if (!UUID.test(input.orderId)) throw notFound();
  const orderId = input.orderId.toLowerCase();
  const deliveryApi = createDeliveryApi();

  const preCheck = await withTenant(pools.appDb, tenant, async ({ client }) => {
    const found = await client.query<{ id: string }>(
      'SELECT id FROM ordering.orders WHERE id = $1',
      [orderId],
    );
    if (found.rowCount === 0) return null;
    return { summary: await deliveryApi.getOrderDeliverySummaryRow(client, { orderId }) };
  });
  if (preCheck === null) throw notFound();

  const resolvedPreDelivery = await deliveryApi.resolveSummaryDriverName(
    pools.identityPool,
    tenant,
    preCheck.summary,
  );
  const knownDriverName = resolvedPreDelivery?.driverName ?? '';

  const scope = `B9:${orderId}`;
  const hash = requestHash(orderId, {
    status: input.target,
    ...(input.note !== undefined ? { note: input.note } : {}),
  });
  const claim = await withTenant(pools.appDb, tenant, (tx) =>
    idempotency.claim(scope, input.staffId, input.key, hash, tx.client),
  );
  if (claim.status === 'completed') {
    if (claim.record.requestHash !== hash) throw reuse();
    return claim.record.response as AdminOrderView;
  }
  if (claim.status === 'in_progress') throw inProgress(claim.retryAfter);

  try {
    return await withTenant(pools.appDb, tenant, async ({ client }) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `order:${orderId}`,
      ]);
      const found = await client.query<{
        id: string;
        distributor_id: string;
        status: string;
      }>(
        `SELECT id, distributor_id, status
           FROM ordering.orders
          WHERE id = $1
          FOR UPDATE`,
        [orderId],
      );
      const current = found.rows[0];
      if (!current) throw notFound();

      if (input.target === 'cancelled') {
        if (current.status === 'shipped') throw notCancellable();
        if (!CANCELLABLE_STATUSES.has(current.status)) throw invalidTransition();
      } else {
        if (current.status !== FORWARD_FROM[input.target]) throw invalidTransition();
      }

      if (input.target === 'delivered') {
        const active = await deliveryApi.hasActiveDelivery(client, { orderId });
        if (active) throw activeDeliveryExists();
      }

      const updated =
        input.target === 'cancelled'
          ? await client.query(
              `UPDATE ordering.orders
                  SET status = 'cancelled', cancel_reason = $2
                WHERE id = $1 AND status IN ('pending', 'confirmed', 'packing')
                RETURNING id`,
              [orderId, input.note ?? ''],
            )
          : await client.query(
              `UPDATE ordering.orders
                  SET status = $2
                WHERE id = $1 AND status = $3
                RETURNING id`,
              [orderId, input.target, current.status],
            );
      if (updated.rowCount !== 1) throw invalidTransition();

      let closedDeliveryId: string | null = null;
      if (input.target === 'cancelled') {
        closedDeliveryId = await deliveryApi.closeActiveDeliveryForOrderCancel(client, {
          orderId,
          staffId: input.staffId,
          staffRole: input.staffRole,
        });
      } else if (input.target === 'shipped') {
        await deliveryApi.ensureVerificationCodeOnOrderShipped(client, { orderId });
      }

      const summaryRow = await deliveryApi.getOrderDeliverySummaryRow(client, { orderId });
      const driverName =
        summaryRow && preCheck.summary && summaryRow.driverId === preCheck.summary.driverId
          ? knownDriverName
          : '';
      const view = await readAdminOrderView(client, {
        orderId,
        delivery: summaryRow ? { ...summaryRow, driverName } : null,
      });
      if (!view) throw notFound();

      await client.query(
        `INSERT INTO platform.audit_log (
           id, at, actor_type, actor_id, actor_name, distributor_id,
           action, entity, entity_id, data, ip
         ) VALUES ($1, now(), 'staff', $2, $3, $4, $5, 'order', $6, $7, $8)`,
        [
          randomUUID(),
          input.staffId,
          input.staffRole,
          current.distributor_id,
          input.target === 'cancelled'
            ? 'order_cancelled'
            : input.target === 'delivered'
              ? 'order_delivered_manual'
              : 'order_status_updated',
          orderId,
          JSON.stringify({
            orderId,
            statusBefore: current.status,
            statusAfter: input.target,
            ...(input.note ? { note: input.note } : {}),
            ...(closedDeliveryId ? { closedDeliveryId } : {}),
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
