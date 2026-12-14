import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import {
  findActiveShopkeeperStatus,
  findShopkeeperOrderById,
  listShopkeeperOrderItems,
} from '../infra/repositories/appOrdersRepository.js';
import { mapOrderRows, type AppOrder } from './getMyOrders.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Normalises an order id path parameter; returns null for non-UUID inputs so callers get uniform 404. */
export function readOrderId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return UUID.test(trimmed) ? trimmed : null;
}

export async function getMyOrder(
  pool: pg.Pool,
  tenant: TenantContext,
  orderId: string,
): Promise<AppOrder> {
  const shopkeeperId = tenant.shopkeeperId;
  if (!shopkeeperId) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');

  return withTenant(pool, tenant, async ({ client }) => {
    if ((await findActiveShopkeeperStatus(client, shopkeeperId)) !== 'active') {
      throw new AppError('NOT_FOUND', 404, 'Resource not found');
    }
    const order = await findShopkeeperOrderById(client, shopkeeperId, orderId);
    if (!order) {
      throw new AppError('NOT_FOUND', 404, 'Resource not found');
    }
    const items = await listShopkeeperOrderItems(client, [order.id]);
    const [mapped] = mapOrderRows([order], items);
    if (!mapped) throw new AppError('NOT_FOUND', 404, 'Resource not found');
    return mapped;
  });
}
