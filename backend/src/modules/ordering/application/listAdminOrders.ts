import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import { createDeliveryApi } from '../../delivery/api.js';
import { ORDER_STATUSES } from '../domain/orderStatus.js';
import {
  ADMIN_ORDER_LIST_LIMIT,
  findAdminOrderRows,
  listAdminOrderItemsByOrderIds,
  retailerExists,
  type AdminOrderQueryFilters,
} from '../infra/repositories/adminOrdersRepository.js';
import {
  assembleAdminOrderView,
  readAdminOrderView,
  type AdminOrderItemReadRow,
  type AdminOrderReadRow,
  type AdminOrderView,
} from './adminOrder.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const Q_MAX = 100;
const CITY_MAX = 80;

const notFound = () => new AppError('NOT_FOUND', 404, 'Resource not found');
const validationFailed = () =>
  new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');

export interface AdminOrderingPools {
  appDb: pg.Pool;
  identityPool?: pg.Pool;
}

function readOptionalUuid(value: unknown): string | null {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw validationFailed();
  return value.toLowerCase();
}

function readOptionalString(value: unknown, max: number): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string') throw validationFailed();
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (Array.from(trimmed).length > max || /\p{Cc}/u.test(trimmed)) throw validationFailed();
  return trimmed;
}

function readOptionalDate(value: unknown): Date | null {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string') throw validationFailed();
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw validationFailed();
  return new Date(ms);
}

function readOptionalStatus(value: unknown): string | null {
  if (value === undefined || value === '' || value === 'all') return null;
  if (typeof value !== 'string' || !(ORDER_STATUSES as readonly string[]).includes(value)) {
    throw validationFailed();
  }
  return value;
}

function readOptionalDriverFilter(value: unknown): string | null {
  if (value === undefined || value === '' || value === 'all') return null;
  if (typeof value !== 'string') throw validationFailed();
  if (value === 'unassigned' || value === 'awaiting') return value;
  if (!UUID.test(value)) throw validationFailed();
  return value.toLowerCase();
}

export function parseAdminOrderFilters(query: unknown): Omit<AdminOrderQueryFilters, 'retailerId'> {
  const source =
    typeof query === 'object' && query !== null ? (query as Record<string, unknown>) : {};
  return {
    q: readOptionalString(source['q'], Q_MAX),
    status: readOptionalStatus(source['status']),
    distributorId: readOptionalUuid(source['distributorId']),
    city: readOptionalString(source['city'], CITY_MAX),
    from: readOptionalDate(source['from']),
    to: readOptionalDate(source['to']),
    driver: readOptionalDriverFilter(source['driver']),
  };
}

function groupItemsByOrderId(
  items: readonly AdminOrderItemReadRow[],
): Map<string, AdminOrderItemReadRow[]> {
  const map = new Map<string, AdminOrderItemReadRow[]>();
  for (const item of items) {
    if (!item.order_id) continue;
    const list = map.get(item.order_id);
    if (list) list.push(item);
    else map.set(item.order_id, [item]);
  }
  return map;
}

async function hydrateOrderRows(
  pools: AdminOrderingPools,
  tenant: TenantContext,
  orderRows: readonly AdminOrderReadRow[],
  itemRows: readonly AdminOrderItemReadRow[],
  summaryMap: Map<
    string,
    {
      id: string;
      driverId: string;
      status: string;
      sequence: number;
      submittedAt: string | null;
      confirmedAt: string | null;
      rejectionReason: string | null;
    }
  >,
): Promise<AdminOrderView[]> {
  const deliveryApi = createDeliveryApi();
  const driverNames = await deliveryApi.resolveDeliveryDriverNames(pools.identityPool, tenant, [
    ...summaryMap.values(),
  ]);
  const itemsByOrder = groupItemsByOrderId(itemRows);

  return orderRows.map((row) => {
    const summary = summaryMap.get(row.id) ?? null;
    const delivery = summary
      ? { ...summary, driverName: driverNames.get(summary.driverId) ?? '' }
      : null;
    return assembleAdminOrderView(row, itemsByOrder.get(row.id) ?? [], delivery);
  });
}

async function fetchAndHydrateOrders(
  pools: AdminOrderingPools,
  tenant: TenantContext,
  filters: AdminOrderQueryFilters,
  verifyRetailerId?: string,
): Promise<AdminOrderView[]> {
  const deliveryApi = createDeliveryApi();
  const fetched = await withTenant(pools.appDb, tenant, async ({ client }) => {
    if (verifyRetailerId && !(await retailerExists(client, verifyRetailerId))) {
      throw notFound();
    }
    const orderRows = await findAdminOrderRows(client, filters, ADMIN_ORDER_LIST_LIMIT);
    const orderIds = orderRows.map((o) => o.id);
    const [itemRows, summaryMap] = await Promise.all([
      listAdminOrderItemsByOrderIds(client, orderIds),
      deliveryApi.getOrderDeliverySummaryRows(client, { orderIds }),
    ]);
    return { orderRows, itemRows, summaryMap };
  });

  return hydrateOrderRows(pools, tenant, fetched.orderRows, fetched.itemRows, fetched.summaryMap);
}

/** B7: admin orders table filtered under RLS (`orders_tenant`). */
export async function listAdminOrders(
  pools: AdminOrderingPools,
  tenant: TenantContext,
  filters: Omit<AdminOrderQueryFilters, 'retailerId'>,
): Promise<AdminOrderView[]> {
  return fetchAndHydrateOrders(pools, tenant, { ...filters, retailerId: null });
}

/** B8: single admin order detail + latest delivery card under RLS (`orders_tenant`). */
export async function getAdminOrder(
  pools: AdminOrderingPools,
  tenant: TenantContext,
  rawOrderId: string,
): Promise<AdminOrderView> {
  if (!UUID.test(rawOrderId)) throw notFound();
  const orderId = rawOrderId.toLowerCase();
  const deliveryApi = createDeliveryApi();

  const { order, summary } = await withTenant(pools.appDb, tenant, async ({ client }) => {
    const view = await readAdminOrderView(client, { orderId, delivery: null });
    if (!view) throw notFound();
    const summaryRow = await deliveryApi.getOrderDeliverySummaryRow(client, { orderId });
    return { order: view, summary: summaryRow };
  });
  const delivery = await deliveryApi.resolveSummaryDriverName(pools.identityPool, tenant, summary);
  return { ...order, delivery };
}

/** B37: retailer order history under staff RLS (`shopkeepers_staff_read` / `orders_tenant`). */
export async function listAdminRetailerOrders(
  pools: AdminOrderingPools,
  tenant: TenantContext,
  rawRetailerId: string,
): Promise<AdminOrderView[]> {
  if (!UUID.test(rawRetailerId)) throw notFound();
  const retailerId = rawRetailerId.toLowerCase();
  return fetchAndHydrateOrders(
    pools,
    tenant,
    {
      q: null,
      status: null,
      distributorId: null,
      city: null,
      from: null,
      to: null,
      driver: null,
      retailerId,
    },
    retailerId,
  );
}
