import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import {
  ADMIN_DELIVERY_COLUMNS,
  ADMIN_DELIVERY_FROM,
  resolveDriverNames,
  toAdminDelivery,
  type AdminDeliveryRow,
  type AdminDeliveryView,
} from './adminDelivery.js';

/**
 * B68: the admin delivery queue. Visibility is decided by RLS, never by the query: a staff token in
 * one tenant sees that tenant's assignments (`assignments_staff_tenant`, 0029) and a platform-scoped
 * super admin sees every tenant. The filters only narrow within what RLS already admits.
 *
 * Order and filters mirror the frontend mock exactly: newest delivery day first, then route
 * sequence; `status=all` and `range=all` mean "no filter". The frozen contract has no paging, so the
 * list carries an explicit cap rather than an unbounded scan (same rule as B33/C9).
 */
export const ADMIN_DELIVERIES_MAX = 500;

export const DELIVERY_STATUSES = [
  'assigned',
  'awaiting_confirmation',
  'confirmed',
  'rejected',
  'cancelled',
] as const;

export type DeliveryStatusFilter = (typeof DELIVERY_STATUSES)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const validationFailed = () =>
  new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');

/** An id filter must be a UUID: a non-UUID would be a Postgres cast error, not an empty page. */
function readIdFilter(value: unknown): string | null {
  if (value === undefined) return null;
  if (typeof value !== 'string' || !UUID.test(value)) throw validationFailed();
  return value.toLowerCase();
}

/** `all` is the frontend's "no filter" sentinel and is accepted as a NULL parameter. */
export function readDeliveryStatusFilter(value: unknown): DeliveryStatusFilter | null {
  if (value === undefined || value === 'all') return null;
  if (typeof value !== 'string') throw validationFailed();
  if (!(DELIVERY_STATUSES as readonly string[]).includes(value)) throw validationFailed();
  return value as DeliveryStatusFilter;
}

export function readDeliveryRangeFilter(value: unknown): 'today' | null {
  if (value === undefined || value === 'all') return null;
  if (value !== 'today') throw validationFailed();
  return 'today';
}

export interface AdminDeliveryListQuery {
  driverId: string | null;
  orderId: string | null;
  status: DeliveryStatusFilter | null;
  range: 'today' | null;
}

export function readAdminDeliveryListQuery(query: unknown): AdminDeliveryListQuery {
  const source =
    typeof query === 'object' && query !== null ? (query as Record<string, unknown>) : {};
  return {
    driverId: readIdFilter(source['driverId']),
    orderId: readIdFilter(source['orderId']),
    status: readDeliveryStatusFilter(source['status']),
    range: readDeliveryRangeFilter(source['range']),
  };
}

export interface AdminDeliveryPools {
  /** `vproject_app`: reads the assignments/orders/shops through the RLS policies. */
  appDb: pg.Pool;
  /** `vproject_identity`: the only role that can read the driver's label. Optional, see above. */
  identityPool?: pg.Pool;
}

export async function listAdminDeliveries(
  pools: AdminDeliveryPools,
  tenant: TenantContext,
  filters: AdminDeliveryListQuery,
): Promise<AdminDeliveryView[]> {
  const found = await withTenant(pools.appDb, tenant, ({ client }) =>
    client.query<AdminDeliveryRow>(
      `SELECT ${ADMIN_DELIVERY_COLUMNS}
         ${ADMIN_DELIVERY_FROM}
        WHERE ($1::uuid IS NULL OR d.driver_id = $1::uuid)
          AND ($2::uuid IS NULL OR d.order_id = $2::uuid)
          AND ($3::text IS NULL OR d.status = $3)
          AND ($4::text IS NULL OR o.delivery_date = CURRENT_DATE)
        ORDER BY o.delivery_date DESC, d.sequence ASC, d.id ASC
        LIMIT $5`,
      [filters.driverId, filters.orderId, filters.status, filters.range, ADMIN_DELIVERIES_MAX],
    ),
  );
  const names = await resolveDriverNames(
    pools.identityPool,
    tenant,
    found.rows.map((row) => row.driver_id),
  );
  return found.rows.map((row) => toAdminDelivery(row, names));
}

/** One delivery under the same visibility, or undefined for a missing/foreign/unparseable id. */
export async function findAdminDeliveryRow(
  client: pg.PoolClient,
  id: string,
): Promise<AdminDeliveryRow | undefined> {
  if (!UUID.test(id)) return undefined;
  const found = await client.query<AdminDeliveryRow>(
    `SELECT ${ADMIN_DELIVERY_COLUMNS} ${ADMIN_DELIVERY_FROM} WHERE d.id = $1`,
    [id.toLowerCase()],
  );
  return found.rows[0];
}

export function isDeliveryId(value: string): boolean {
  return UUID.test(value);
}
