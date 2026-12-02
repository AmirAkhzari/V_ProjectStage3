import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import {
  DRIVER_STOP_COLUMNS,
  DRIVER_STOP_FROM,
  toStop,
  type DriverStopView,
  type StopRow,
} from './driverStop.js';

export interface DriverTodayView {
  date: string;
  stats: { total: number; confirmed: number; awaiting: number; remaining: number };
  stops: DriverStopView[];
}

/**
 * C5: both statements share one transaction, so the assignment policy (`app.driver_id`) and the
 * distributor policies (`app.distributor_id`) apply to the same snapshot. `driver_id` is repeated
 * from the session principal as defense in depth, never from the request.
 */
export async function getDriverToday(
  pool: pg.Pool,
  tenant: TenantContext,
): Promise<DriverTodayView> {
  return withTenant(pool, tenant, async ({ client }) => {
    const today = await client.query<{ today: string }>('SELECT CURRENT_DATE::text AS today');
    const found = await client.query<StopRow>(
      `SELECT ${DRIVER_STOP_COLUMNS}
         ${DRIVER_STOP_FROM}
        WHERE d.driver_id = $1
          AND o.delivery_date = CURRENT_DATE
        ORDER BY d.sequence, d.id`,
      [tenant.driverId],
    );
    const stops = found.rows.map(toStop);
    // Same buckets as the frontend summary: cancelled stops are listed but not counted.
    const active = stops.filter((stop) => stop.status !== 'cancelled');
    return {
      date: today.rows[0]?.today ?? '',
      stats: {
        total: active.length,
        confirmed: active.filter((stop) => stop.status === 'confirmed').length,
        awaiting: active.filter((stop) => stop.status === 'awaiting_confirmation').length,
        remaining: active.filter((stop) => stop.status === 'assigned' || stop.status === 'rejected')
          .length,
      },
      stops,
    };
  });
}
