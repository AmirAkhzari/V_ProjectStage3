import { createHash, randomUUID } from 'node:crypto';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import type { IdempotencyStore } from '../../../platform/http/idempotency.js';
import { createOrderingApi } from '../../ordering/api.js';
import { resolveDriverNames, toAdminDelivery, type AdminDeliveryView } from './adminDelivery.js';
import {
  findAdminDeliveryRow,
  isDeliveryId,
  type AdminDeliveryPools,
} from './listAdminDeliveries.js';

/**
 * B69/B70: the admin decides a delivery whose code the server already validated (C8). This is the
 * only path that moves an order to `delivered` — the driver never can, and 0029's restrictive
 * policy enforces that at the database level too.
 *
 * Both decisions share one use case because they share every guard: visibility, the
 * `awaiting_confirmation` precondition, the idempotent claim and the audit row. They differ only in
 * the columns they stamp and in whether the order moves.
 *
 * Order matters and follows B27/B83: parse → UUID pre-check → RLS read (a foreign id is a 404
 * *before* any Idempotency-Key row exists) → claim/replay → one transaction holding the guarded
 * UPDATE, the order transition, the audit row and the completed key.
 */
export type DeliveryDecision = 'confirm' | 'reject';

/** B70's `ReasonRequest`: 3..500, trimmed, never truncated (same rule as B83). */
export const REJECTION_REASON_MIN = 3;
export const REJECTION_REASON_MAX = 500;

const notFound = () => new AppError('NOT_FOUND', 404, 'Resource not found');
const validationFailed = () =>
  new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
const reasonRequired = () => new AppError('REASON_REQUIRED', 422, 'Reason is required');
const reasonTooLong = () =>
  new AppError('REASON_TOO_LONG', 422, 'Reason is too long', { max: REJECTION_REASON_MAX });
const reuse = () =>
  new AppError('IDEMPOTENCY_KEY_REUSE', 422, 'Idempotency key was reused with a different body');
const inProgress = (retryAfter: number) =>
  new AppError('IDEMPOTENCY_IN_PROGRESS', 409, 'Request with this key is in progress', {
    retryAfter,
  });
/** The delivery exists but is not in the one state a decision may act on. */
const notAwaiting = () =>
  new AppError('INVALID_TRANSITION', 409, 'Delivery is not awaiting confirmation');
/** B69 only: the order left `shipped` (cancelled, or already delivered by another path). */
const orderNotShipped = () =>
  new AppError('ORDER_NOT_SHIPPED', 409, 'Order is not in a deliverable state');

/**
 * B69's body is optional and carries nothing. An unexpected key is a 400 rather than a silently
 * ignored field, so a client cannot believe it set a reason or an actor (B4's empty-body rule).
 */
export function assertEmptyDecisionBody(body: unknown): void {
  if (body === undefined || body === null) return;
  if (typeof body !== 'object' || Array.isArray(body)) throw validationFailed();
  if (Object.keys(body).length > 0) throw validationFailed();
}

/**
 * `ReasonRequest.strict()` parsed by hand so the two length failures keep their own contract codes
 * instead of collapsing into VALIDATION_FAILED. Trim first, then measure code points.
 */
export function parseRejectionReason(body: unknown): string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw reasonRequired();
  if (Object.keys(body).some((key) => key !== 'reason')) throw validationFailed();
  const raw = (body as { reason?: unknown }).reason;
  if (typeof raw !== 'string') throw reasonRequired();
  const reason = raw.trim();
  const points = Array.from(reason);
  if (points.length < REJECTION_REASON_MIN) throw reasonRequired();
  if (points.length > REJECTION_REASON_MAX) throw reasonTooLong();
  // C0/C1 controls would let a reason forge a log line or an audit entry.
  if (/\p{Cc}/u.test(reason)) throw validationFailed();
  return reason;
}

export interface DecideDeliveryInput {
  decision: DeliveryDecision;
  deliveryId: string;
  /** Present for B70 only; already parsed by `parseRejectionReason`. */
  reason?: string;
  key: string;
  staffId: string;
  staffRole: string;
  ip: string | null;
}

const scopeOf = (decision: DeliveryDecision, id: string): string =>
  `${decision === 'confirm' ? 'B69' : 'B70'}:${id}`;

function requestHash(input: DecideDeliveryInput): string {
  return createHash('sha256')
    .update(
      JSON.stringify(
        input.decision === 'reject'
          ? { decision: input.decision, reason: input.reason ?? '' }
          : { decision: input.decision },
      ),
    )
    .digest('hex');
}

export async function decideDelivery(
  pools: AdminDeliveryPools,
  tenant: TenantContext,
  idempotency: IdempotencyStore,
  input: DecideDeliveryInput,
): Promise<AdminDeliveryView> {
  if (!isDeliveryId(input.deliveryId)) throw notFound();
  // The scope key is the canonical id, so an upper-case call and a lower-case replay share one row.
  const id = input.deliveryId.toLowerCase();
  const current = await withTenant(pools.appDb, tenant, ({ client }) =>
    findAdminDeliveryRow(client, id),
  );
  // A foreign tenant's delivery and a missing one are the same 404, and neither writes a key row.
  if (!current) throw notFound();

  // The driver cannot change during a decision, so its label is resolved once, before the write.
  const names = await resolveDriverNames(pools.identityPool, tenant, [current.driver_id]);
  const scope = scopeOf(input.decision, id);
  const hash = requestHash(input);
  const claim = await withTenant(pools.appDb, tenant, (tx) =>
    idempotency.claim(scope, input.staffId, input.key, hash, tx.client),
  );
  if (claim.status === 'completed') {
    if (claim.record.requestHash !== hash) throw reuse();
    // A replay is the stored response: no second transition, no second audit row.
    return claim.record.response as AdminDeliveryView;
  }
  if (claim.status === 'in_progress') throw inProgress(claim.retryAfter);

  try {
    return await withTenant(pools.appDb, tenant, async ({ client }) => {
      // B10 and B9 take the order advisory lock and order row before delivery locks.
      // Use the scoped pre-read only to locate the lock, then recheck both rows under lock.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `order:${current.order_id}`,
      ]);
      const lockedOrder = await createOrderingApi().findOrderForAssignment(client, {
        orderId: current.order_id,
      });
      if (!lockedOrder) throw notFound();
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `delivery:${id}`,
      ]);
      const row = await findAdminDeliveryRow(client, id);
      if (
        !row ||
        row.order_id !== lockedOrder.id ||
        row.distributor_id !== lockedOrder.distributorId
      )
        throw notFound();
      if (row.status !== 'awaiting_confirmation') throw notAwaiting();
      // Captured before the UPDATE so the audit records the state that was decided, not the result.
      const statusBefore = row.status;

      // The status guard is repeated in the WHERE clause: a concurrent change must lose, not
      // overwrite. `updated_at` is the only shared column both decisions stamp.
      const updated =
        input.decision === 'confirm'
          ? await client.query(
              `UPDATE delivery.assignments
                  SET status = 'confirmed', confirmed_at = now(),
                      confirmed_by = $2::uuid, confirmed_by_name = $3, updated_at = now()
                WHERE id = $1 AND status = 'awaiting_confirmation'
                RETURNING id`,
              [id, input.staffId, input.staffRole],
            )
          : await client.query(
              `UPDATE delivery.assignments
                  SET status = 'rejected', rejected_at = now(),
                      rejected_by = $2::uuid, rejected_by_name = $3,
                      rejection_reason = $4, updated_at = now()
                WHERE id = $1 AND status = 'awaiting_confirmation'
                RETURNING id`,
              [id, input.staffId, input.staffRole, input.reason ?? ''],
            );
      if (updated.rowCount !== 1) throw notAwaiting();

      if (input.decision === 'confirm') {
        // `ordering` owns the order write; it runs in this same transaction so a failed transition
        // rolls the assignment back with it. B70 leaves the order shipped on purpose.
        const moved = await createOrderingApi().markOrderDelivered(client, {
          orderId: row.order_id,
        });
        if (!moved) throw orderNotShipped();
      }

      const fresh = await findAdminDeliveryRow(client, id);
      if (!fresh) throw notFound();
      const view = toAdminDelivery(fresh, names);

      await client.query(
        `INSERT INTO platform.audit_log (
           id, at, actor_type, actor_id, actor_name, distributor_id,
           action, entity, entity_id, data, ip
         ) VALUES ($1, now(), 'staff', $2, $3, $4, $5, 'delivery', $6, $7, $8)`,
        [
          randomUUID(),
          input.staffId,
          input.staffRole,
          tenant.distributorId ?? row.distributor_id,
          input.decision === 'confirm' ? 'delivery_confirmed' : 'delivery_rejected',
          id,
          JSON.stringify({
            deliveryId: id,
            orderId: row.order_id,
            orderNumber: row.order_number,
            driverId: row.driver_id,
            statusBefore,
            statusAfter: view.status,
            ...(input.decision === 'confirm'
              ? { orderStatusAfter: view.orderStatus }
              : { reason: input.reason ?? '' }),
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
    // Dropping the in-progress row is a policy-checked write too, so it needs the same GUCs.
    await withTenant(pools.appDb, tenant, (tx) =>
      idempotency.abandon(scope, input.staffId, input.key, tx.client),
    ).catch(() => {});
    throw error;
  }
}
