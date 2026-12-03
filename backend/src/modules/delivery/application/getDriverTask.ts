import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import {
  DRIVER_STOP_COLUMNS,
  DRIVER_STOP_FROM,
  toStop,
  type DriverStopView,
  type StopRow,
} from './driverStop.js';

/** Same 5-try / 15-minute window as the driver frontend's mock. */
export const MAX_VERIFICATION_ATTEMPTS = 5;
export const VERIFICATION_LOCK_MINUTES = 15;

export const VERIFY_BLOCKED_REASONS = [
  'not_dispatched',
  'awaiting_confirmation',
  'confirmed',
  'rejected',
  'cancelled',
  'rate_limited',
] as const;

export type VerifyBlockedReason = (typeof VERIFY_BLOCKED_REASONS)[number];

export interface DeliveryItemView {
  id: string;
  name: string;
  qty: number;
  unitsPerCarton: number;
}

export interface DriverTaskView extends DriverStopView {
  items: DeliveryItemView[];
  instructions: string | null;
  verification: {
    codeLength: number;
    canSubmitCode: boolean;
    blockedReason: VerifyBlockedReason | null;
    attemptsRemaining: number;
    lockedUntil: string | null;
  };
}

export interface TaskRow extends StopRow {
  instructions: string | null;
  verification_code: string | null;
  verification_attempts: number;
  verification_locked_until: Date | null;
  /** Evaluated by Postgres so a lock expiry never depends on the app clock. */
  locked: boolean;
}

export interface DeliveryItemRow {
  id: string;
  name: string;
  qty: number;
  units_per_carton: number;
}

/** `locked` is computed in the same statement (`verification_locked_until > now()`). */
export const TASK_SELECT = `SELECT ${DRIVER_STOP_COLUMNS},
              o.instructions,
              d.verification_code,
              d.verification_attempts,
              d.verification_locked_until,
              (d.verification_locked_until IS NOT NULL
                AND d.verification_locked_until > now()) AS locked
         ${DRIVER_STOP_FROM}
        WHERE d.id = $1
          AND d.driver_id = $2`;

export const ORDER_ITEMS_SELECT = `SELECT id, name, qty, units_per_carton
         FROM ordering.order_items
        WHERE order_id = $1
        ORDER BY name, id`;

/**
 * A live lock already sits at the cap (C8 sets both in one UPDATE); an expired one starts a fresh
 * window, which is how the frontend mock resets the counter too.
 */
function effectiveAttempts(row: TaskRow): number {
  return !row.locked && row.verification_locked_until ? 0 : row.verification_attempts;
}

function blockedReasonOf(row: TaskRow): VerifyBlockedReason | null {
  if (row.status === 'cancelled' || row.order_status === 'cancelled') return 'cancelled';
  if (row.status === 'awaiting_confirmation') return 'awaiting_confirmation';
  if (row.status === 'confirmed') return 'confirmed';
  if (row.status === 'rejected') return 'rejected';
  // No code means the order never reached dispatch, whatever the assignment status says.
  if (row.order_status !== 'shipped' || !row.verification_code) return 'not_dispatched';
  if (row.locked) return 'rate_limited';
  return null;
}

function verificationOf(row: TaskRow): DriverTaskView['verification'] {
  const reason = blockedReasonOf(row);
  return {
    codeLength: row.verification_code?.length ?? 0,
    canSubmitCode: reason === null,
    blockedReason: reason,
    attemptsRemaining: Math.max(0, MAX_VERIFICATION_ATTEMPTS - effectiveAttempts(row)),
    lockedUntil: row.locked ? (row.verification_locked_until?.toISOString() ?? null) : null,
  };
}

export function taskOf(row: TaskRow, items: readonly DeliveryItemRow[]): DriverTaskView {
  return {
    ...toStop(row),
    items: items.map((item) => ({
      id: item.id,
      name: item.name,
      qty: item.qty,
      unitsPerCarton: item.units_per_carton,
    })),
    instructions: row.instructions,
    verification: verificationOf(row),
  };
}

/** C7: one assignment with its items and the verification state; `undefined` when not the owner. */
export async function getDriverTask(
  pool: pg.Pool,
  tenant: TenantContext,
  deliveryId: string,
): Promise<DriverTaskView | undefined> {
  return withTenant(pool, tenant, async ({ client }) => {
    const found = await client.query<TaskRow>(TASK_SELECT, [deliveryId, tenant.driverId]);
    const row = found.rows[0];
    if (!row) return undefined;
    const items = await client.query<DeliveryItemRow>(ORDER_ITEMS_SELECT, [row.order_id]);
    return taskOf(row, items.rows);
  });
}
