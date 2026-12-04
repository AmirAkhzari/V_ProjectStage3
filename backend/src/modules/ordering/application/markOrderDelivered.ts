import type pg from 'pg';

/**
 * The order side of B69. `ordering` owns `ordering.orders`, so the delivery module never writes it
 * directly: it composes this call inside its own tenant transaction, exactly as `membership`
 * composes `payment.createSubscriptionPayment`. The caller's `PoolClient` carries the tenant GUCs,
 * so `orders_tenant` (0026) and `orders_staff_update` (0029) both apply.
 *
 * The guard is in the WHERE clause, not a prior SELECT: `shipped -> delivered` is the only forward
 * edge the admin pipeline allows, and a concurrent transition must lose rather than overwrite.
 * Returns false when the order is not shipped or RLS hides it; the caller turns that into a 409.
 */
export async function markOrderDelivered(
  client: pg.PoolClient,
  input: { orderId: string },
): Promise<boolean> {
  const updated = await client.query(
    `UPDATE ordering.orders SET status = 'delivered'
      WHERE id = $1 AND status = 'shipped'
      RETURNING id`,
    [input.orderId],
  );
  return updated.rowCount === 1;
}
