import type pg from 'pg';
import type { TenantContext } from '../../platform/db/tenant.js';
import {
  closeActiveDeliveryForOrderCancel,
  ensureVerificationCodeOnOrderShipped,
  getOrderDeliverySummaryRow,
  getOrderDeliverySummaryRows,
  hasActiveDelivery,
  resolveDeliveryDriverNames,
  resolveSummaryDriverName,
  type OrderDeliverySummaryRow,
} from './application/manageDeliveries.js';

export type { OrderDeliverySummaryRow };

/**
 * Public synchronous API of the `delivery` module (§9.3 rules 1 and 5). Together with `events.ts` this
 * is the only file other modules may import. Operations take the caller's transaction so an order
 * transition (B9) can check/close/dispatch deliveries atomically inside its own tenant transaction.
 */
export interface DeliveryApi {
  hasActiveDelivery(client: pg.PoolClient, input: { orderId: string }): Promise<boolean>;
  closeActiveDeliveryForOrderCancel(
    client: pg.PoolClient,
    input: { orderId: string; staffId: string; staffRole: string },
  ): Promise<string | null>;
  ensureVerificationCodeOnOrderShipped(
    client: pg.PoolClient,
    input: { orderId: string },
  ): Promise<void>;
  getOrderDeliverySummaryRow(
    client: pg.PoolClient,
    input: { orderId: string },
  ): Promise<OrderDeliverySummaryRow | null>;
  getOrderDeliverySummaryRows(
    client: pg.PoolClient,
    input: { orderIds: readonly string[] },
  ): Promise<Map<string, OrderDeliverySummaryRow>>;
  resolveSummaryDriverName(
    identityPool: pg.Pool | undefined,
    tenant: TenantContext,
    summary: OrderDeliverySummaryRow | null,
  ): Promise<(OrderDeliverySummaryRow & { driverName: string }) | null>;
  resolveDeliveryDriverNames(
    identityPool: pg.Pool | undefined,
    tenant: TenantContext,
    summaries: readonly OrderDeliverySummaryRow[],
  ): Promise<Map<string, string>>;
}

export function createDeliveryApi(): DeliveryApi {
  return {
    hasActiveDelivery,
    closeActiveDeliveryForOrderCancel,
    ensureVerificationCodeOnOrderShipped,
    getOrderDeliverySummaryRow,
    getOrderDeliverySummaryRows,
    resolveSummaryDriverName,
    resolveDeliveryDriverNames,
  };
}
