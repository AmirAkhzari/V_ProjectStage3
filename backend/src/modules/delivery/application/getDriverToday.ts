import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';

/** Mirrors `TodaySummary`/`DriverStop` in the driver frontend. `deliveryDate` is a calendar day. */
export interface DriverStopView {
  id: string;
  sequence: number;
  orderId: string;
  orderNumber: string;
  orderStatus: string;
  status: string;
  closedReason: string | null;
  shop: {
    name: string;
    phone: string | null;
    address: string;
    city: string | null;
    lat: number | null;
    lng: number | null;
  };
  deliveryDate: string;
  deliverySlot: string;
  itemsCount: number;
  cartons: number;
  assignedAt: string;
  submittedAt: string | null;
  confirmedAt: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  updatedAt: string;
}

export interface DriverTodayView {
  date: string;
  stats: { total: number; confirmed: number; awaiting: number; remaining: number };
  stops: DriverStopView[];
}

interface StopRow {
  id: string;
  sequence: number;
  status: string;
  closed_reason: string | null;
  assigned_at: Date;
  submitted_at: Date | null;
  confirmed_at: Date | null;
  rejected_at: Date | null;
  rejection_reason: string | null;
  updated_at: Date;
  order_id: string;
  order_number: string;
  order_status: string;
  delivery_date: string;
  delivery_slot: string;
  shop_name: string;
  shop_phone: string | null;
  shop_address: string;
  shop_city: string | null;
  shop_lat: number | null;
  shop_lng: number | null;
  items_count: number;
  cartons: number;
}

/**
 * C5: both statements share one transaction, so the assignment policy (`app.driver_id`) and the
 * distributor policies (`app.distributor_id`) apply to the same snapshot. `driver_id` is repeated
 * from the session principal as defense in depth, never from the request. `cartons` is the
 * item-quantity sum, exactly what both frontends display.
 */
export async function getDriverToday(
  pool: pg.Pool,
  tenant: TenantContext,
): Promise<DriverTodayView> {
  return withTenant(pool, tenant, async ({ client }) => {
    const today = await client.query<{ today: string }>('SELECT CURRENT_DATE::text AS today');
    const found = await client.query<StopRow>(
      `SELECT d.id, d.sequence, d.status, d.closed_reason, d.assigned_at, d.submitted_at,
              d.confirmed_at, d.rejected_at, d.rejection_reason, d.updated_at,
              o.id AS order_id, o.number AS order_number, o.status AS order_status,
              o.delivery_date::text AS delivery_date, o.delivery_slot,
              s.name AS shop_name, s.phone AS shop_phone, s.address AS shop_address,
              s.city AS shop_city, s.lat AS shop_lat, s.lng AS shop_lng,
              COALESCE(i.items_count, 0)::int AS items_count,
              COALESCE(i.cartons, 0)::int AS cartons
         FROM delivery.assignments d
         JOIN ordering.orders o ON o.id = d.order_id
         JOIN customers.shops s ON s.id = o.shop_id
         LEFT JOIN LATERAL (
           SELECT count(*) AS items_count, COALESCE(sum(oi.qty), 0) AS cartons
             FROM ordering.order_items oi
            WHERE oi.order_id = o.id
         ) i ON true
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

function toStop(row: StopRow): DriverStopView {
  return {
    id: row.id,
    sequence: row.sequence,
    orderId: row.order_id,
    orderNumber: row.order_number,
    orderStatus: row.order_status,
    status: row.status,
    closedReason: row.closed_reason,
    shop: {
      name: row.shop_name,
      phone: row.shop_phone,
      address: row.shop_address,
      city: row.shop_city,
      lat: row.shop_lat,
      lng: row.shop_lng,
    },
    deliveryDate: row.delivery_date,
    deliverySlot: row.delivery_slot,
    itemsCount: row.items_count,
    cartons: row.cartons,
    assignedAt: row.assigned_at.toISOString(),
    submittedAt: row.submitted_at?.toISOString() ?? null,
    confirmedAt: row.confirmed_at?.toISOString() ?? null,
    rejectedAt: row.rejected_at?.toISOString() ?? null,
    rejectionReason: row.rejection_reason,
    updatedAt: row.updated_at.toISOString(),
  };
}
