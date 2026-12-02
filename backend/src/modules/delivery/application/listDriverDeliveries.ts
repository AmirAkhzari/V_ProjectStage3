import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import {
  DRIVER_STOP_COLUMNS,
  DRIVER_STOP_FROM,
  toStop,
  type DriverStopView,
  type StopRow,
} from './driverStop.js';

/** The driver frontend's `HistoryFilter`; `status` is an assignment status, not an order one. */
export const HISTORY_STATUSES = [
  'all',
  'confirmed',
  'awaiting_confirmation',
  'rejected',
  'cancelled',
] as const;

export type HistoryStatus = (typeof HISTORY_STATUSES)[number];

/**
 * C6: the driver's closed-out assignments, newest delivery day first (same order and same
 * "anything that left `assigned`" rule as the frontend's history list). `driver_id` comes from
 * the session principal, never from the request.
 */
export async function listDriverDeliveries(
  pool: pg.Pool,
  tenant: TenantContext,
  status: HistoryStatus = 'all',
): Promise<DriverStopView[]> {
  return withTenant(pool, tenant, async ({ client }) => {
    const found = await client.query<StopRow>(
      `SELECT ${DRIVER_STOP_COLUMNS}
         ${DRIVER_STOP_FROM}
        WHERE d.driver_id = $1
          AND d.status <> 'assigned'
          AND ($2::text IS NULL OR d.status = $2)
        ORDER BY o.delivery_date DESC, d.sequence, d.id`,
      [tenant.driverId, status === 'all' ? null : status],
    );
    return found.rows.map(toStop);
  });
}
