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

export interface AdminOrderReadRow {
  id: string;
  number: string;
  status: string;
  created_at: Date;
  delivery_date: string;
  delivery_slot: string;
  subtotal?: string | number | null;
  discount?: string | number | null;
  delivery_fee?: string | number | null;
  total?: string | number | null;
  address_label?: string | null;
  distributor_name?: string | null;
  cancel_reason: string | null;
  distributor_id: string;
  shop_id: string;
  shopkeeper_id?: string | null;
  shop_name: string;
  shop_phone: string | null;
  shop_city: string | null;
  shop_address: string;
}

export interface AdminOrderItemReadRow {
  id: string;
  order_id?: string;
  name: string;
  qty: number;
  units_per_carton: number;
  unit_price?: string | number | null;
}

function toIntOrZero(value: string | number | null | undefined): number {
  if (value === undefined || value === null) return 0;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

export function assembleAdminOrderView(
  row: AdminOrderReadRow,
  items: readonly AdminOrderItemReadRow[],
  delivery: AdminOrderDeliverySummary | null,
): AdminOrderView {
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    createdAt:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    deliveryDate: row.delivery_date,
    deliverySlot: row.delivery_slot,
    subtotal: toIntOrZero(row.subtotal),
    discount: toIntOrZero(row.discount),
    deliveryFee: toIntOrZero(row.delivery_fee),
    total: toIntOrZero(row.total),
    distributorId: row.distributor_id,
    distributorName: row.distributor_name ?? '',
    retailerId: row.shopkeeper_id ?? row.shop_id,
    retailerName: row.shop_name,
    retailerPhone: row.shop_phone ?? '',
    addressLabel:
      row.address_label && row.address_label.length > 0 ? row.address_label : row.shop_address,
    city: row.shop_city ?? '',
    items: items.map((item) => {
      const unitPrice = toIntOrZero(item.unit_price);
      return {
        productId: item.id,
        name: item.name,
        qty: item.qty,
        unitsPerCarton: item.units_per_carton,
        unitPrice,
        lineTotal: unitPrice * item.qty,
      };
    }),
    paymentMethod: 'gateway',
    paymentStatus: 'pending',
    events: [],
    ...(row.cancel_reason ? { cancelReason: row.cancel_reason } : {}),
    delivery,
  };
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
  const found = await client.query<AdminOrderReadRow>(
    `SELECT o.id, o.number, o.status, o.created_at,
            o.delivery_date::text AS delivery_date, o.delivery_slot, o.cancel_reason,
            o.subtotal, o.discount, o.delivery_fee, o.total, o.address_label,
            o.distributor_id, COALESCE(NULLIF(o.distributor_name, ''), d.name) AS distributor_name,
            o.shop_id, o.shopkeeper_id, s.name AS shop_name, s.phone AS shop_phone,
            s.city AS shop_city, s.address AS shop_address
       FROM ordering.orders o
       JOIN tenancy.distributors d ON d.id = o.distributor_id
       JOIN customers.shops s ON s.id = o.shop_id
      WHERE o.id = $1`,
    [input.orderId],
  );
  const row = found.rows[0];
  if (!row) return undefined;

  const itemsRes = await client.query<AdminOrderItemReadRow>(
    `SELECT id, name, qty, units_per_carton, unit_price
       FROM ordering.order_items
      WHERE order_id = $1
      ORDER BY name, id`,
    [input.orderId],
  );

  return assembleAdminOrderView(row, itemsRes.rows, input.delivery);
}
