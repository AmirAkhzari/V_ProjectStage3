/** The `DriverStop` read model shared by C5 (today) and C6 (history). `deliveryDate` is a day. */
export interface DriverStopView {
  id: string;
  sequence: number;
  orderId: string;
  orderNumber: string;
  orderStatus: string;
  status: string;
  closedReason: string | null;
  shop: {
    name: string;
    phone: string | null;
    address: string;
    city: string | null;
    lat: number | null;
    lng: number | null;
  };
  deliveryDate: string;
  deliverySlot: string;
  itemsCount: number;
  cartons: number;
  assignedAt: string;
  submittedAt: string | null;
  confirmedAt: string | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
  updatedAt: string;
}

export interface StopRow {
  id: string;
  sequence: number;
  status: string;
  closed_reason: string | null;
  assigned_at: Date;
  submitted_at: Date | null;
  confirmed_at: Date | null;
  rejected_at: Date | null;
  rejection_reason: string | null;
  updated_at: Date;
  order_id: string;
  order_number: string;
  order_status: string;
  delivery_date: string;
  delivery_slot: string;
  shop_name: string;
  shop_phone: string | null;
  shop_address: string;
  shop_city: string | null;
  shop_lat: number | null;
  shop_lng: number | null;
  items_count: number;
  cartons: number;
}

/**
 * One SELECT list and join tree for the driver reads, so today, history and the task cannot drift.
 * `cartons` is the item-quantity sum, exactly what both frontends display.
 */
export const DRIVER_STOP_COLUMNS = `d.id, d.sequence, d.status, d.closed_reason, d.assigned_at,
              d.submitted_at, d.confirmed_at, d.rejected_at, d.rejection_reason, d.updated_at,
              o.id AS order_id, o.number AS order_number, o.status AS order_status,
              o.delivery_date::text AS delivery_date, o.delivery_slot,
              s.name AS shop_name, s.phone AS shop_phone, s.address AS shop_address,
              s.city AS shop_city, s.lat AS shop_lat, s.lng AS shop_lng,
              COALESCE(i.items_count, 0)::int AS items_count,
              COALESCE(i.cartons, 0)::int AS cartons`;

export const DRIVER_STOP_FROM = `FROM delivery.assignments d
         JOIN ordering.orders o ON o.id = d.order_id
         JOIN customers.shops s ON s.id = o.shop_id
         LEFT JOIN LATERAL (
           SELECT count(*) AS items_count, COALESCE(sum(oi.qty), 0) AS cartons
             FROM ordering.order_items oi
            WHERE oi.order_id = o.id
         ) i ON true`;

export function toStop(row: StopRow): DriverStopView {
  return {
    id: row.id,
    sequence: row.sequence,
    orderId: row.order_id,
    orderNumber: row.order_number,
    orderStatus: row.order_status,
    status: row.status,
    closedReason: row.closed_reason,
    shop: {
      name: row.shop_name,
      phone: row.shop_phone,
      address: row.shop_address,
      city: row.shop_city,
      lat: row.shop_lat,
      lng: row.shop_lng,
    },
    deliveryDate: row.delivery_date,
    deliverySlot: row.delivery_slot,
    itemsCount: row.items_count,
    cartons: row.cartons,
    assignedAt: row.assigned_at.toISOString(),
    submittedAt: row.submitted_at?.toISOString() ?? null,
    confirmedAt: row.confirmed_at?.toISOString() ?? null,
    rejectedAt: row.rejected_at?.toISOString() ?? null,
    rejectionReason: row.rejection_reason,
    updatedAt: row.updated_at.toISOString(),
  };
}
