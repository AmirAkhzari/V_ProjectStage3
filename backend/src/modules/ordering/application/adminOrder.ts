import type pg from 'pg';

export interface AdminOrderDeliverySummary {
  id: string;
  driverId: string;
  driverName: string;
  status: string;
  sequence: number;
  submittedAt: string | null;
  confirmedAt: string | null;
  rejectionReason: string | null;
}

export interface AdminOrderItemView {
  productId: string;
  name: string;
  qty: number;
  unitsPerCarton: number;
  unitPrice: number;
  lineTotal: number;
}

export interface AdminOrderView {
  id: string;
  number: string;
  status: string;
  createdAt: string;
  deliveryDate: string;
  deliverySlot: string;
  subtotal: number;
  discount: number;
  deliveryFee: number;
  total: number;
  distributorId: string;
  distributorName: string;
  retailerId: string;
  retailerName: string;
  retailerPhone: string;
  addressLabel: string;
  city: string;
  items: AdminOrderItemView[];
  paymentMethod: 'gateway' | 'wallet';
  paymentStatus: string;
  events: { status: string; at: string; note?: string }[];
  cancelReason?: string;
  delivery: AdminOrderDeliverySummary | null;
}

export interface OrderLockRow {
  id: string;
  distributorId: string;
  status: string;
  deliveryDate: string;
}

interface OrderReadRow {
  id: string;
  number: string;
  status: string;
  created_at: Date;
  delivery_date: string;
  delivery_slot: string;
  cancel_reason: string | null;
  distributor_id: string;
  distributor_name: string;
  shop_id: string;
  shop_name: string;
  shop_phone: string | null;
  shop_city: string | null;
  shop_address: string;
}

interface OrderItemRow {
  id: string;
  name: string;
  qty: number;
  units_per_carton: number;
}

/**
 * Guarded `packing -> shipped` transition for B67 (`dispatchRoute`). Mirrors `markOrderDelivered`:
 * RLS (`orders_tenant`, `orders_staff_update`) and the status predicate both run inside the caller's
 * tenant transaction.
 */
export async function markOrderShipped(
  client: pg.PoolClient,
  input: { orderId: string },
): Promise<boolean> {
  const updated = await client.query(
    `UPDATE ordering.orders SET status = 'shipped'
      WHERE id = $1 AND status = 'packing'
      RETURNING id`,
    [input.orderId],
  );
  return updated.rowCount === 1;
}

export async function findOrderForAssignment(
  client: pg.PoolClient,
  input: { orderId: string },
): Promise<OrderLockRow | undefined> {
  const found = await client.query<{
    id: string;
    distributor_id: string;
    status: string;
    delivery_date: string;
  }>(
    `SELECT id, distributor_id, status, delivery_date::text AS delivery_date
       FROM ordering.orders
      WHERE id = $1
      FOR UPDATE`,
    [input.orderId],
  );
  const row = found.rows[0];
  if (!row) return undefined;
  return {
    id: row.id,
    distributorId: row.distributor_id,
    status: row.status,
    deliveryDate: row.delivery_date,
  };
}

/**
 * Shared `Order` projection for B9 and B10, aligned with `mapOrder` in `Admin-app-Frontend`.
 * Financial columns (`subtotal`, `discount`, `deliveryFee`, `total`, `paymentMethod`,
 * `paymentStatus`, `events`) are documented defaults until checkout/order-ledger slices land.
 */
export async function readAdminOrderView(
  client: pg.PoolClient,
  input: { orderId: string; delivery: AdminOrderDeliverySummary | null },
): Promise<AdminOrderView | undefined> {
  const found = await client.query<OrderReadRow>(
    `SELECT o.id, o.number, o.status, o.created_at,
            o.delivery_date::text AS delivery_date, o.delivery_slot, o.cancel_reason,
            o.distributor_id, d.name AS distributor_name,
            s.id AS shop_id, s.name AS shop_name, s.phone AS shop_phone,
            s.city AS shop_city, s.address AS shop_address
       FROM ordering.orders o
       JOIN tenancy.distributors d ON d.id = o.distributor_id
       JOIN customers.shops s ON s.id = o.shop_id
      WHERE o.id = $1`,
    [input.orderId],
  );
  const row = found.rows[0];
  if (!row) return undefined;

  const itemsRes = await client.query<OrderItemRow>(
    `SELECT id, name, qty, units_per_carton
       FROM ordering.order_items
      WHERE order_id = $1
      ORDER BY name, id`,
    [input.orderId],
  );

  return {
    id: row.id,
    number: row.number,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    deliveryDate: row.delivery_date,
    deliverySlot: row.delivery_slot,
    subtotal: 0,
    discount: 0,
    deliveryFee: 0,
    total: 0,
    distributorId: row.distributor_id,
    distributorName: row.distributor_name,
    retailerId: row.shop_id,
    retailerName: row.shop_name,
    retailerPhone: row.shop_phone ?? '',
    addressLabel: row.shop_address,
    city: row.shop_city ?? '',
    items: itemsRes.rows.map((item) => ({
      productId: item.id,
      name: item.name,
      qty: item.qty,
      unitsPerCarton: item.units_per_carton,
      unitPrice: 0,
      lineTotal: 0,
    })),
    paymentMethod: 'gateway',
    paymentStatus: 'pending',
    events: [],
    ...(row.cancel_reason ? { cancelReason: row.cancel_reason } : {}),
    delivery: input.delivery,
  };
}
