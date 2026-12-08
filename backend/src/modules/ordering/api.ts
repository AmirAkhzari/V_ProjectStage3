import type pg from 'pg';
import {
  findOrderForAssignment,
  markOrderShipped,
  readAdminOrderView,
  type AdminOrderDeliverySummary,
  type AdminOrderView,
  type OrderLockRow,
} from './application/adminOrder.js';
import { markOrderDelivered } from './application/markOrderDelivered.js';

export type { AdminOrderDeliverySummary, AdminOrderView, OrderLockRow };

/**
 * Public synchronous API of the `ordering` module (§9.3 rules 1 and 5). Together with `events.ts` this
 * is the only file other modules may import. Operations take the caller's transaction so a delivery
 * decision can be composed atomically with the caller's own checks (B69/B67/B10 run inside
 * `delivery`'s tenant transaction, the same composition A15 uses for `payment`).
 */
export interface OrderingApi {
  /**
   * `shipped -> delivered`, guarded in the WHERE clause. False means the order was not shipped or
   * is not visible to the caller's tenant; the caller decides the status code.
   */
  markOrderDelivered(client: pg.PoolClient, input: { orderId: string }): Promise<boolean>;
  /** `packing -> shipped`, guarded in the WHERE clause (B67). */
  markOrderShipped(client: pg.PoolClient, input: { orderId: string }): Promise<boolean>;
  /** Reads and locks the order row for assignment checks (B10). */
  findOrderForAssignment(
    client: pg.PoolClient,
    input: { orderId: string },
  ): Promise<OrderLockRow | undefined>;
  /** Reads the full `Order` projection inside the caller's tenant transaction (B10). */
  readAdminOrderView(
    client: pg.PoolClient,
    input: { orderId: string; delivery: AdminOrderDeliverySummary | null },
  ): Promise<AdminOrderView | undefined>;
}

export function createOrderingApi(): OrderingApi {
  return {
    markOrderDelivered,
    markOrderShipped,
    findOrderForAssignment,
    readAdminOrderView,
  };
}
