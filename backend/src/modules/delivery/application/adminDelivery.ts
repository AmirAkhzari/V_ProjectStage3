import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';

/**
 * The `Delivery` read model shared by B68 (queue), B69 (confirm) and B70 (reject), aligned with
 * `Delivery` in the admin frontend. The frozen 200s are `Placeholder`, so the frontend type is the
 * shape contract; every field below is either a column, a join or a documented empty fallback.
 *
 * It is deliberately separate from the driver's `DriverStop`: the admin sees the whole tenant and
 * the decision actors, the driver sees one task and the verification state. They share the basket
 * rule (`cartons` is the item-quantity sum) so the two apps cannot disagree on a stop's size.
 */
export interface AdminDeliveryView {
  id: string;
  orderId: string;
  orderNumber: string;
  distributorId: string;
  driverId: string;
  driverName: string;
  sequence: number;
  status: string;
  closedReason: string | null;
  retailerName: string;
  city: string;
  addressLabel: string;
  deliveryDate: string;
  deliverySlot: string;
  cartons: number;
  orderStatus: string;
  assignedAt: string;
  assignedByName: string;
  submittedAt: string | null;
  confirmedAt: string | null;
  confirmedByName: string | null;
  rejectedAt: string | null;
  rejectedByName: string | null;
  rejectionReason: string | null;
  failedAttempts: number;
}

export interface AdminDeliveryRow {
  id: string;
  distributor_id: string;
  driver_id: string;
  sequence: number;
  status: string;
  closed_reason: string | null;
  assigned_at: Date;
  submitted_at: Date | null;
  confirmed_at: Date | null;
  confirmed_by_name: string | null;
  rejected_at: Date | null;
  rejected_by_name: string | null;
  rejection_reason: string | null;
  verification_attempts: number;
  order_id: string;
  order_number: string;
  order_status: string;
  delivery_date: string;
  delivery_slot: string;
  retailer_name: string;
  shop_city: string | null;
  shop_address: string;
  cartons: number;
}

/**
 * One SELECT list and join tree for the admin delivery reads, so the queue and the two decision
 * responses cannot drift. `verification_code` is deliberately absent: the code is the customer's
 * secret and the admin panel never displays it.
 */
export const ADMIN_DELIVERY_COLUMNS = `d.id, d.distributor_id, d.driver_id, d.sequence, d.status,
              d.closed_reason, d.assigned_at, d.submitted_at, d.confirmed_at, d.confirmed_by_name,
              d.rejected_at, d.rejected_by_name, d.rejection_reason, d.verification_attempts,
              o.id AS order_id, o.number AS order_number, o.status AS order_status,
              o.delivery_date::text AS delivery_date, o.delivery_slot,
              s.name AS retailer_name, s.city AS shop_city, s.address AS shop_address,
              COALESCE(i.cartons, 0)::int AS cartons`;

export const ADMIN_DELIVERY_FROM = `FROM delivery.assignments d
         JOIN ordering.orders o ON o.id = d.order_id
         JOIN customers.shops s ON s.id = o.shop_id
         LEFT JOIN LATERAL (
           SELECT COALESCE(sum(oi.qty), 0) AS cartons
             FROM ordering.order_items oi
            WHERE oi.order_id = o.id
         ) i ON true`;

/**
 * `driverName` and `assignedByName` have no column in the app schema.
 *
 * `identity.accounts` is readable only by `vproject_identity`, so the driver's label is resolved
 * through the identity pool exactly as C4 (`getDriverProfile`) and B83 (`unlockDriver`) already do:
 * the `driver_credentials` join is the RLS gate, so a stale or foreign session resolves nothing.
 * `username_norm` is the only driver label the schema stores — there is no display-name column yet.
 *
 * `assignedByName` stays empty until B10 writes an assigner: this slice decides deliveries, it does
 * not create them. Both degrade to `''` rather than inventing a name, matching the frontend's own
 * `mapRetailer`/`mapStaff` fallbacks.
 */
export async function resolveDriverNames(
  identityPool: pg.Pool | undefined,
  tenant: TenantContext,
  driverIds: readonly string[],
): Promise<Map<string, string>> {
  const unique = [...new Set(driverIds)];
  if (!identityPool || unique.length === 0) return new Map();
  const found = await withTenant(identityPool, tenant, ({ client }) =>
    client.query<{ id: string; username_norm: string | null }>(
      `SELECT a.id, a.username_norm
         FROM identity.accounts a
         JOIN identity.driver_credentials c ON c.account_id = a.id
        WHERE a.id = ANY($1::uuid[]) AND a.typ = 'driver'`,
      [unique],
    ),
  );
  return new Map(found.rows.map((row) => [row.id, row.username_norm ?? '']));
}

export function toAdminDelivery(
  row: AdminDeliveryRow,
  driverNames: ReadonlyMap<string, string>,
): AdminDeliveryView {
  return {
    id: row.id,
    orderId: row.order_id,
    orderNumber: row.order_number,
    distributorId: row.distributor_id,
    driverId: row.driver_id,
    driverName: driverNames.get(row.driver_id) ?? '',
    sequence: row.sequence,
    status: row.status,
    closedReason: row.closed_reason,
    retailerName: row.retailer_name,
    city: row.shop_city ?? '',
    addressLabel: row.shop_address,
    deliveryDate: row.delivery_date,
    deliverySlot: row.delivery_slot,
    cartons: row.cartons,
    orderStatus: row.order_status,
    assignedAt: row.assigned_at.toISOString(),
    // No assigner column until B10; never guess a name from the deciding staff member.
    assignedByName: '',
    submittedAt: row.submitted_at?.toISOString() ?? null,
    confirmedAt: row.confirmed_at?.toISOString() ?? null,
    confirmedByName: row.confirmed_by_name,
    rejectedAt: row.rejected_at?.toISOString() ?? null,
    rejectedByName: row.rejected_by_name,
    rejectionReason: row.rejection_reason,
    failedAttempts: row.verification_attempts,
  };
}
