import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import { isSafeAppUrl } from '../../../platform/settings/appConfig.js';
import { toClientStatus, type ClientOrderStatus, type OrderStatus } from '../domain/orderStatus.js';
import {
  APP_ORDER_LIST_LIMIT,
  findActiveShopkeeperStatus,
  listShopkeeperOrderItems,
  listShopkeeperOrders,
  type ShopkeeperOrderItemRow,
  type ShopkeeperOrderRow,
} from '../infra/repositories/appOrdersRepository.js';

export interface AppOrderItem {
  id: string;
  name: string;
  price: number;
  img: string;
  unitsPerCarton: number;
  qty: number;
}
export interface AppOrder {
  id: string;
  number: string;
  status: OrderStatus;
  clientStatus: ClientOrderStatus;
  createdAt: string;
  deliveryDate: string;
  deliverySlot: string;
  subtotal: number;
  discount: number;
  deliveryFee: number;
  total: number;
  distributorId: string;
  distributorName: string;
  addressLabel: string;
  items: AppOrderItem[];
}
export interface GetMyOrdersResult {
  orders: AppOrder[];
  truncated: boolean;
}

export function parseNonNegativeSafeInt(raw: string | number): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new AppError('INTERNAL', 500, 'Internal server error');
  }
  return value;
}

export function mapOrderRows(
  orderRows: readonly ShopkeeperOrderRow[],
  itemRows: readonly ShopkeeperOrderItemRow[],
): AppOrder[] {
  const byOrder = new Map<string, AppOrderItem[]>();
  for (const item of itemRows) {
    const mapped: AppOrderItem = {
      id: item.id,
      name: item.name,
      price: parseNonNegativeSafeInt(item.unit_price),
      img: item.image_url !== null && isSafeAppUrl(item.image_url) ? item.image_url : '',
      unitsPerCarton: item.units_per_carton,
      qty: item.qty,
    };
    const list = byOrder.get(item.order_id);
    if (list) list.push(mapped);
    else byOrder.set(item.order_id, [mapped]);
  }

  return orderRows.map((o) => {
    const status = o.status as OrderStatus;
    const d = o.created_at;
    const createdAt = (d instanceof Date ? d : new Date(d)).toISOString();
    return {
      id: o.id,
      number: o.number,
      status,
      clientStatus: toClientStatus(status),
      createdAt,
      deliveryDate: o.delivery_date,
      deliverySlot: o.delivery_slot,
      subtotal: parseNonNegativeSafeInt(o.subtotal),
      discount: parseNonNegativeSafeInt(o.discount),
      deliveryFee: parseNonNegativeSafeInt(o.delivery_fee),
      total: parseNonNegativeSafeInt(o.total),
      distributorId: o.distributor_id,
      distributorName: o.distributor_name,
      addressLabel: o.address_label,
      items: byOrder.get(o.id) ?? [],
    };
  });
}

export async function getMyOrders(
  pool: pg.Pool,
  tenant: TenantContext,
  txProbe?: (client: pg.PoolClient) => Promise<void>,
): Promise<GetMyOrdersResult> {
  const shopkeeperId = tenant.shopkeeperId;
  if (!shopkeeperId) throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');

  return withTenant(pool, tenant, async ({ client }) => {
    if (txProbe) await txProbe(client);
    if ((await findActiveShopkeeperStatus(client, shopkeeperId)) !== 'active') {
      throw new AppError('NOT_FOUND', 404, 'Resource not found');
    }
    const fetched = await listShopkeeperOrders(client, shopkeeperId, APP_ORDER_LIST_LIMIT + 1);
    const truncated = fetched.length > APP_ORDER_LIST_LIMIT;
    const orders = truncated ? fetched.slice(0, APP_ORDER_LIST_LIMIT) : fetched;
    const items = await listShopkeeperOrderItems(
      client,
      orders.map((o) => o.id),
    );
    return { orders: mapOrderRows(orders, items), truncated };
  });
}
