import type pg from 'pg';
import type { AdminOrderItemReadRow, AdminOrderReadRow } from '../../application/adminOrder.js';

export const ADMIN_ORDER_LIST_LIMIT = 500;

export interface AdminOrderQueryFilters {
  q: string | null;
  status: string | null;
  distributorId: string | null;
  city: string | null;
  from: Date | null;
  to: Date | null;
  driver: string | null;
  retailerId: string | null;
}

export function escapeLikePattern(raw: string): string {
  return raw.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export async function findAdminOrderRows(
  client: pg.PoolClient,
  filters: AdminOrderQueryFilters,
  limit: number = ADMIN_ORDER_LIST_LIMIT,
): Promise<AdminOrderReadRow[]> {
  const qPattern = filters.q ? `%${escapeLikePattern(filters.q)}%` : null;
  const driverMode =
    filters.driver === 'unassigned'
      ? 'unassigned'
      : filters.driver === 'awaiting'
        ? 'awaiting'
        : filters.driver !== null
          ? 'driver_id'
          : null;
  const driverId = driverMode === 'driver_id' ? filters.driver : null;

  const { rows } = await client.query<AdminOrderReadRow>(
    `SELECT o.id, o.number, o.status, o.created_at,
            o.delivery_date::text AS delivery_date, o.delivery_slot, o.cancel_reason,
            o.subtotal, o.discount, o.delivery_fee, o.total, o.address_label,
            o.distributor_id, COALESCE(NULLIF(o.distributor_name, ''), d.name) AS distributor_name,
            o.shop_id, o.shopkeeper_id, s.name AS shop_name, s.phone AS shop_phone,
            s.city AS shop_city, s.address AS shop_address
       FROM ordering.orders o
       JOIN tenancy.distributors d ON d.id = o.distributor_id
       JOIN customers.shops s ON s.id = o.shop_id
      WHERE ($1::text IS NULL OR (
              o.number ILIKE $1 ESCAPE '\\'
              OR s.name ILIKE $1 ESCAPE '\\'
              OR COALESCE(s.phone, '') ILIKE $1 ESCAPE '\\'
            ))
        AND ($2::text IS NULL OR o.status = $2)
        AND ($3::uuid IS NULL OR o.distributor_id = $3::uuid)
        AND ($4::text IS NULL OR COALESCE(s.city, '') = $4)
        AND ($5::timestamptz IS NULL OR o.created_at >= $5)
        AND ($6::timestamptz IS NULL OR o.created_at <= $6)
        AND ($7::uuid IS NULL OR o.shopkeeper_id = $7::uuid OR o.shop_id = $7::uuid)
        AND (
          $8::text IS NULL
          OR (
            $8 = 'unassigned' AND NOT EXISTS (
              SELECT 1 FROM delivery.assignments a
               WHERE a.order_id = o.id AND a.status IN ('assigned', 'awaiting_confirmation')
            )
          )
          OR (
            $8 = 'awaiting' AND EXISTS (
              SELECT 1 FROM delivery.assignments a
               WHERE a.order_id = o.id AND a.status = 'awaiting_confirmation'
            )
          )
          OR (
            $8 = 'driver_id' AND EXISTS (
              SELECT 1 FROM delivery.assignments a
               WHERE a.order_id = o.id
                 AND a.driver_id = $9::uuid
                 AND a.status IN ('assigned', 'awaiting_confirmation')
            )
          )
        )
      ORDER BY o.created_at DESC, o.id DESC
      LIMIT $10`,
    [
      qPattern,
      filters.status,
      filters.distributorId,
      filters.city,
      filters.from,
      filters.to,
      filters.retailerId,
      driverMode,
      driverId,
      limit,
    ],
  );
  return rows;
}

export async function listAdminOrderItemsByOrderIds(
  client: pg.PoolClient,
  orderIds: readonly string[],
): Promise<AdminOrderItemReadRow[]> {
  if (orderIds.length === 0) return [];
  const { rows } = await client.query<AdminOrderItemReadRow>(
    `SELECT id, order_id, name, qty, units_per_carton, unit_price
       FROM ordering.order_items
      WHERE order_id = ANY($1::uuid[])
      ORDER BY order_id ASC, name ASC, id ASC`,
    [orderIds],
  );
  return rows;
}

export async function retailerExists(client: pg.PoolClient, retailerId: string): Promise<boolean> {
  const { rows } = await client.query<{ present: boolean }>(
    `SELECT (
       EXISTS (SELECT 1 FROM customers.shopkeepers WHERE id = $1::uuid)
       OR EXISTS (SELECT 1 FROM customers.shops WHERE id = $1::uuid)
     ) AS present`,
    [retailerId],
  );
  return rows[0]?.present === true;
}
