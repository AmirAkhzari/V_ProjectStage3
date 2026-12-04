import type pg from 'pg';
import { markOrderDelivered } from './application/markOrderDelivered.js';

/**
 * Public synchronous API of the `ordering` module (§9.3 rules 1 and 5). Together with `events.ts` this
 * is the only file other modules may import. Operations take the caller's transaction so a delivery
 * decision can be composed atomically with the caller's own checks (B69 runs this inside
 * `delivery`'s tenant transaction, the same composition A15 uses for `payment`).
 */
export interface OrderingApi {
  /**
   * `shipped -> delivered`, guarded in the WHERE clause. False means the order was not shipped or
   * is not visible to the caller's tenant; the caller decides the status code.
   */
  markOrderDelivered(client: pg.PoolClient, input: { orderId: string }): Promise<boolean>;
}

export function createOrderingApi(): OrderingApi {
  return { markOrderDelivered };
}
