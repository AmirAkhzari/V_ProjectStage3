import { createHash } from 'node:crypto';
import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import type { IdempotencyStore } from '../../../platform/http/idempotency.js';
import {
  MAX_VERIFICATION_ATTEMPTS,
  ORDER_ITEMS_SELECT,
  TASK_SELECT,
  VERIFICATION_LOCK_MINUTES,
  taskOf,
  type DeliveryItemRow,
  type DriverTaskView,
  type TaskRow,
} from './getDriverTask.js';

export type VerifyOutcome =
  | 'valid'
  | 'invalid'
  | 'rate_limited'
  | 'already_submitted'
  | 'already_confirmed'
  | 'order_cancelled'
  | 'not_assigned'
  | 'not_dispatched';

/** Mirrors `SubmitCodeResult` in the driver frontend; every outcome is a 200 body. */
export type SubmitCodeResult =
  | { ok: true; outcome: 'valid'; task: DriverTaskView }
  | {
      ok: false;
      outcome: Exclude<VerifyOutcome, 'valid'>;
      attemptsRemaining: number | null;
      lockedUntil: string | null;
    };

interface SubmitDeliveryCodeInput {
  pool: pg.Pool;
  tenant: TenantContext;
  idempotency: IdempotencyStore;
  deliveryId: string;
  code: string;
  key: string;
}

/** 0028 binds an app-role idempotency row to `C8:<driver_id>` in both scope and subject. */
const scopeOf = (driverId: string): string => `C8:${driverId}`;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const reuse = () =>
  new AppError('IDEMPOTENCY_KEY_REUSE', 422, 'Idempotency key was reused with a different body');
const inProgress = (retryAfter: number) =>
  new AppError('IDEMPOTENCY_IN_PROGRESS', 409, 'Request with this key is in progress', {
    retryAfter,
  });

const failed = (
  outcome: Exclude<VerifyOutcome, 'valid'>,
  attemptsRemaining: number | null = null,
  lockedUntil: string | null = null,
): SubmitCodeResult => ({ ok: false, outcome, attemptsRemaining, lockedUntil });

/**
 * The states that answer before the code is compared, in the frontend mock's order.
 * `cancelled` without `order_cancelled` means the task was taken away, so it reads `not_assigned`.
 */
function earlierOutcome(row: TaskRow): SubmitCodeResult | undefined {
  if (row.status === 'cancelled' && row.closed_reason !== 'order_cancelled') {
    return failed('not_assigned');
  }
  if (row.status === 'cancelled' || row.order_status === 'cancelled') {
    return failed('order_cancelled');
  }
  if (row.status === 'confirmed') return failed('already_confirmed');
  if (row.status === 'awaiting_confirmation') return failed('already_submitted');
  if (row.status === 'rejected') return failed('not_assigned');
  if (row.order_status !== 'shipped' || !row.verification_code) return failed('not_dispatched');
  if (row.locked) {
    return failed('rate_limited', 0, row.verification_locked_until?.toISOString() ?? null);
  }
  return undefined;
}

async function apply(
  client: pg.PoolClient,
  row: TaskRow,
  driverId: string,
  code: string,
): Promise<SubmitCodeResult> {
  const earlier = earlierOutcome(row);
  if (earlier) return earlier;

  if (row.verification_code !== code) {
    // An expired lock starts a fresh window; nothing else resets the counter.
    const next = (row.verification_locked_until ? 0 : row.verification_attempts) + 1;
    const updated = await client.query<{ verification_locked_until: Date | null }>(
      `UPDATE delivery.assignments
          SET verification_attempts = $2::integer,
              verification_locked_until = CASE
                WHEN $2::integer >= $3::integer THEN now() + make_interval(mins => $4::integer)
                ELSE NULL
              END,
              updated_at = now()
        WHERE id = $1
          AND status = 'assigned'
          AND verification_code IS NOT NULL
        RETURNING verification_locked_until`,
      [row.id, next, MAX_VERIFICATION_ATTEMPTS, VERIFICATION_LOCK_MINUTES],
    );
    if (updated.rowCount !== 1) {
      const latest = (await client.query<TaskRow>(TASK_SELECT, [row.id, driverId])).rows[0];
      return latest ? (earlierOutcome(latest) ?? failed('not_assigned')) : failed('not_assigned');
    }
    const lockedUntil = updated.rows[0]?.verification_locked_until ?? null;
    return next >= MAX_VERIFICATION_ATTEMPTS
      ? failed('rate_limited', 0, lockedUntil?.toISOString() ?? null)
      : failed('invalid', MAX_VERIFICATION_ATTEMPTS - next);
  }

  const submitted = await client.query<{ id: string }>(
    `UPDATE delivery.assignments
        SET status = 'awaiting_confirmation',
            submitted_at = now(),
            verification_attempts = 0,
            verification_locked_until = NULL,
            updated_at = now()
      WHERE id = $1
        AND status = 'assigned'
        AND verification_code = $2
      RETURNING id`,
    [row.id, code],
  );
  if (submitted.rowCount !== 1) {
    const latest = (await client.query<TaskRow>(TASK_SELECT, [row.id, driverId])).rows[0];
    return latest ? (earlierOutcome(latest) ?? failed('not_assigned')) : failed('not_assigned');
  }
  const fresh = (await client.query<TaskRow>(TASK_SELECT, [row.id, driverId])).rows[0] ?? row;
  const items = await client.query<DeliveryItemRow>(ORDER_ITEMS_SELECT, [row.order_id]);
  return { ok: true, outcome: 'valid', task: taskOf(fresh, items.rows) };
}

/**
 * C8: authz → idempotency replay → one PG transaction (advisory lock per delivery, the code
 * comparison, the attempt counter) → completed idempotency in the same transaction.
 */
export async function submitDeliveryCode(
  input: SubmitDeliveryCodeInput,
): Promise<SubmitCodeResult> {
  const { pool, tenant, idempotency, deliveryId, code, key } = input;
  const driverId = tenant.driverId;
  if (!driverId) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');

  const requestHash = createHash('sha256')
    .update(JSON.stringify({ deliveryId, code }))
    .digest('hex');
  const scope = scopeOf(driverId);
  // The claim runs inside a tenant transaction: 0028's policy reads app.driver_id from it.
  const claim = await withTenant(pool, tenant, (tx) =>
    idempotency.claim(scope, driverId, key, requestHash, tx.client),
  );
  if (claim.status === 'completed') {
    if (claim.record.requestHash !== requestHash) throw reuse();
    return claim.record.response as SubmitCodeResult;
  }
  if (claim.status === 'in_progress') throw inProgress(claim.retryAfter);

  try {
    return await withTenant(pool, tenant, async ({ client }) => {
      const normalizedId = UUID.test(deliveryId) ? deliveryId.toLowerCase() : deliveryId;
      // Serialize C8 per delivery with B10/B67/B69/B70/B81 and other C8 attempts so a cancelled
      // assignment cannot be moved back to awaiting_confirmation (and vice versa).
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `delivery:${normalizedId}`,
      ]);
      const row = UUID.test(normalizedId)
        ? (await client.query<TaskRow>(TASK_SELECT, [normalizedId, driverId])).rows[0]
        : undefined;
      const result = row ? await apply(client, row, driverId, code) : failed('not_assigned');
      await idempotency.complete(
        scope,
        driverId,
        key,
        { requestHash, statusCode: 200, response: result },
        client,
      );
      return result;
    });
  } catch (error) {
    // Dropping the in-progress row is also a policy-checked write, so it needs the same GUCs.
    await withTenant(pool, tenant, (tx) => idempotency.abandon(scope, driverId, key, tx.client)) //
      .catch(() => {});
    throw error;
  }
}
