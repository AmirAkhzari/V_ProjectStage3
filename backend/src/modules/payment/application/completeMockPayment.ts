import type pg from 'pg';
import { z } from 'zod';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const outcomeSchema = z.object({ outcome: z.enum(['ok', 'fail']) }).strict();

export function parseMockCompleteBody(body: unknown): 'ok' | 'fail' {
  const parsed = outcomeSchema.safeParse(body);
  if (!parsed.success)
    throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
  return parsed.data.outcome;
}

export interface MockCompleteOrderView {
  id: string;
  number: string;
  status: string;
  clientStatus: 'current' | 'delivered' | 'cancelled';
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
  items: Array<{
    id: string;
    name: string;
    price: number;
    img: string;
    unitsPerCarton: number;
    qty: number;
  }>;
}

export interface MockCompleteResponse {
  ok: boolean;
  data?: {
    order?: MockCompleteOrderView;
  };
}

function toClientStatus(status: string): 'current' | 'delivered' | 'cancelled' {
  if (status === 'delivered') return 'delivered';
  if (status === 'cancelled') return 'cancelled';
  return 'current';
}

export async function completeMockPayment(
  pool: pg.Pool,
  tenant: TenantContext,
  paymentId: string,
  outcome: 'ok' | 'fail',
): Promise<MockCompleteResponse> {
  if (tenant.subjectType !== 'shopkeeper' || !tenant.shopkeeperId) {
    throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
  }
  if (!UUID.test(paymentId)) {
    throw new AppError('NOT_FOUND', 404, 'Resource not found');
  }
  const normalizedId = paymentId.toLowerCase();

  const orderId = await withTenant(pool, tenant, async ({ client }) => {
    const payRes = await client.query<{
      id: string;
      kind: 'subscription' | 'order';
      orderId: string | null;
      status: string;
    }>(
      `SELECT id::text, kind, order_id::text AS "orderId", status
       FROM payment.payments
       WHERE id = $1
       FOR UPDATE`,
      [normalizedId],
    );
    const payment = payRes.rows[0];
    if (!payment) {
      throw new AppError('NOT_FOUND', 404, 'Resource not found');
    }

    if (payment.status === 'paid') {
      return payment.orderId;
    }
    if (payment.status === 'failed' || payment.status === 'cancelled') {
      if (outcome === 'fail') return null;
      throw new AppError('VALIDATION_FAILED', 409, 'Payment already closed');
    }

    if (outcome === 'ok') {
      await client.query(
        `UPDATE payment.payments
         SET status = 'paid', paid_at = now(), updated_at = now()
         WHERE id = $1`,
        [normalizedId],
      );
      if (payment.kind === 'order' && payment.orderId) {
        await client.query(
          `UPDATE ordering.orders
           SET status = 'pending'
           WHERE id = $1 AND status = 'awaiting_payment'`,
          [payment.orderId],
        );
      }
      return payment.orderId;
    }

    await client.query(
      `UPDATE payment.payments
       SET status = 'failed', updated_at = now()
       WHERE id = $1`,
      [normalizedId],
    );
    if (payment.kind === 'order' && payment.orderId) {
      const cancelled = await client.query<{
        distributorId: string;
        deliveryDate: string;
        deliverySlot: string;
      }>(
        `UPDATE ordering.orders
         SET status = 'cancelled'
         WHERE id = $1 AND status = 'awaiting_payment'
         RETURNING distributor_id::text AS "distributorId", delivery_date::text AS "deliveryDate", delivery_slot AS "deliverySlot"`,
        [payment.orderId],
      );
      const ord = cancelled.rows[0];
      if (ord) {
        await client.query(
          `UPDATE delivery.slot_reservations
           SET reserved_count = GREATEST(0, reserved_count - 1)
           WHERE distributor_id = $1 AND delivery_date = $2::date AND delivery_slot = $3`,
          [ord.distributorId, ord.deliveryDate, ord.deliverySlot],
        );
        const itemRows = await client.query<{ offerId: string | null; qty: number }>(
          `SELECT offer_id::text AS "offerId", qty FROM ordering.order_items WHERE order_id = $1`,
          [payment.orderId],
        );
        for (const item of itemRows.rows) {
          if (!item.offerId) continue;
          await client.query(
            `UPDATE catalog.distributor_products
             SET stock_in_cases = stock_in_cases + $3,
                 available = true,
                 updated_at = now()
             WHERE distributor_id = $1 AND id = $2`,
            [ord.distributorId, item.offerId, item.qty],
          );
        }
      }
    }
    return null;
  });

  if (outcome === 'fail') {
    return { ok: false };
  }
  if (!orderId) {
    return { ok: true, data: {} };
  }

  const order = await withTenant(pool, tenant, async ({ client }) => {
    const ordRes = await client.query<{
      id: string;
      number: string;
      status: string;
      created_at: Date;
      delivery_date: string;
      delivery_slot: string;
      subtotal: number;
      discount: number;
      delivery_fee: number;
      total: number;
      distributor_id: string;
      distributor_name: string;
      address_label: string;
    }>(
      `SELECT id::text, number, status, created_at, delivery_date::text, delivery_slot,
              subtotal::int, discount::int, delivery_fee::int, total::int,
              distributor_id::text, distributor_name, address_label
       FROM ordering.orders
       WHERE id = $1`,
      [orderId],
    );
    const o = ordRes.rows[0];
    if (!o) return undefined;
    const itemsRes = await client.query<{
      id: string;
      name: string;
      unit_price: number;
      image_url: string | null;
      units_per_carton: number;
      qty: number;
    }>(
      `SELECT id::text, name, unit_price::int, image_url, units_per_carton, qty
       FROM ordering.order_items
       WHERE order_id = $1`,
      [orderId],
    );
    return {
      id: o.id,
      number: o.number,
      status: o.status,
      clientStatus: toClientStatus(o.status),
      createdAt: o.created_at instanceof Date ? o.created_at.toISOString() : String(o.created_at),
      deliveryDate: o.delivery_date,
      deliverySlot: o.delivery_slot,
      subtotal: o.subtotal,
      discount: o.discount,
      deliveryFee: o.delivery_fee,
      total: o.total,
      distributorId: o.distributor_id,
      distributorName: o.distributor_name,
      addressLabel: o.address_label,
      items: itemsRes.rows.map((it) => ({
        id: it.id,
        name: it.name,
        price: it.unit_price,
        img: it.image_url ?? '',
        unitsPerCarton: it.units_per_carton,
        qty: it.qty,
      })),
    };
  });

  return { ok: true, data: order ? { order } : {} };
}
