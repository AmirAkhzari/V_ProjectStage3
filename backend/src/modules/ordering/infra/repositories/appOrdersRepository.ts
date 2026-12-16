import type pg from 'pg';

export const APP_ORDER_LIST_LIMIT = 100;

export interface ShopkeeperOrderRow {
  id: string;
  number: string;
  status: string;
  created_at: Date | string;
  delivery_date: string;
  delivery_slot: string;
  subtotal: string | number;
  discount: string | number;
  delivery_fee: string | number;
  total: string | number;
  distributor_id: string;
  distributor_name: string;
  address_label: string;
}

export interface ShopkeeperOrderItemRow {
  id: string;
  order_id: string;
  name: string;
  unit_price: string | number;
  image_url: string | null;
  units_per_carton: number;
  qty: number;
}

export async function findActiveShopkeeperStatus(
  client: pg.PoolClient,
  shopkeeperId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ status: string }>(
    `SELECT status FROM customers.shopkeepers WHERE id = $1`,
    [shopkeeperId],
  );
  return rows[0]?.status ?? null;
}

export async function listShopkeeperOrders(
  client: pg.PoolClient,
  shopkeeperId: string,
  limit: number = APP_ORDER_LIST_LIMIT + 1,
): Promise<ShopkeeperOrderRow[]> {
  // Explicit column list only (A-50-3); explicit owner WHERE + RLS (C-A31-2).
  const { rows } = await client.query<ShopkeeperOrderRow>(
    `SELECT o.id::text AS id, o.number, o.status, o.created_at, o.delivery_date::text AS delivery_date,
            o.delivery_slot, o.subtotal, o.discount, o.delivery_fee, o.total,
            o.distributor_id::text AS distributor_id, o.distributor_name, o.address_label
     FROM ordering.orders o
     WHERE o.shopkeeper_id = $1 AND o.shopkeeper_id IS NOT NULL
     ORDER BY o.created_at DESC, o.id DESC
     LIMIT $2`,
    [shopkeeperId, limit],
  );
  return rows;
}

export async function listShopkeeperOrderItems(
  client: pg.PoolClient,
  orderIds: readonly string[],
): Promise<ShopkeeperOrderItemRow[]> {
  if (orderIds.length === 0) return [];
  const { rows } = await client.query<ShopkeeperOrderItemRow>(
    `SELECT i.id::text AS id, i.order_id::text AS order_id, i.name,
            i.unit_price, i.image_url, i.units_per_carton, i.qty
     FROM ordering.order_items i
     WHERE i.order_id = ANY($1::uuid[])
     ORDER BY i.order_id ASC, i.name ASC, i.id ASC`,
    [orderIds],
  );
  return rows;
}

export async function findShopkeeperOrderById(
  client: pg.PoolClient,
  shopkeeperId: string,
  orderId: string,
): Promise<ShopkeeperOrderRow | null> {
  // Explicit column list (A-50-3); explicit owner WHERE + RLS (C-A31-2, C-A31-3).
  const { rows } = await client.query<ShopkeeperOrderRow>(
    `SELECT o.id::text AS id, o.number, o.status, o.created_at, o.delivery_date::text AS delivery_date,
            o.delivery_slot, o.subtotal, o.discount, o.delivery_fee, o.total,
            o.distributor_id::text AS distributor_id, o.distributor_name, o.address_label
     FROM ordering.orders o
     WHERE o.id = $2 AND o.shopkeeper_id = $1 AND o.shopkeeper_id IS NOT NULL
     LIMIT 1`,
    [shopkeeperId, orderId],
  );
  return rows[0] ?? null;
}
