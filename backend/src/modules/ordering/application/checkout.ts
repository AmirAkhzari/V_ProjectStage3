import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import type { MembershipApi } from '../../membership/api.js';
import { toClientStatus } from '../domain/orderStatus.js';
import type { AppOrder } from './getMyOrders.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const SLOT_TIME = /^\d{2}:\d{2}$/;

const quoteItemSchema = z
  .object({
    productId: z.string().regex(UUID),
    qty: z.number().int().min(1).max(10000),
  })
  .strict();

const quoteBodySchema = z
  .object({
    distributorId: z.string().regex(UUID),
    items: z.array(quoteItemSchema).min(1).max(100),
    couponCode: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

const checkoutBodySchema = z
  .object({
    distributorId: z.string().regex(UUID),
    items: z.array(quoteItemSchema).min(1).max(100),
    couponCode: z.string().trim().min(1).max(64).optional(),
    addressId: z.string().regex(UUID),
    deliveryDate: z.string().regex(ISO_DATE),
    deliverySlot: z.string().regex(SLOT_TIME),
    paymentMethod: z.enum(['gateway', 'wallet']).default('gateway'),
    expectedTotal: z.number().int().min(0).optional(),
    instructions: z.string().trim().max(500).optional(),
  })
  .strict();

export type QuoteInput = z.infer<typeof quoteBodySchema>;
export type CheckoutInput = z.infer<typeof checkoutBodySchema>;

export interface QuoteResult {
  distributorId: string;
  subtotal: number;
  discount: number;
  deliveryFee: number;
  total: number;
  items: Array<{
    offerId: string;
    name: string;
    img: string;
    unitPrice: number;
    unitsPerCarton: number;
    qty: number;
    lineTotal: number;
  }>;
}

export interface CheckoutResult {
  order: AppOrder;
  payment: {
    id: string;
    amount: number;
    status: 'pending' | 'paid';
  };
}

export function parseQuoteBody(body: unknown): QuoteInput {
  const parsed = quoteBodySchema.safeParse(body);
  if (!parsed.success)
    throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
  return parsed.data;
}

export function parseCheckoutBody(body: unknown): CheckoutInput {
  const parsed = checkoutBodySchema.safeParse(body);
  if (!parsed.success)
    throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
  return parsed.data;
}

interface OfferSnapshotRow {
  id: string;
  name: string;
  imageUrl: string | null;
  pricePerCase: number;
  stockInCases: number;
  minOrderQty: number;
  unitsPerCase: number;
  available: boolean;
}

async function computeQuoteInTx(
  pool: pg.Pool,
  client: pg.PoolClient,
  membershipApi: MembershipApi,
  tenant: TenantContext,
  input: { distributorId: string; items: Array<{ productId: string; qty: number }> },
): Promise<QuoteResult & { distributorName: string }> {
  const distId = input.distributorId.toLowerCase();
  const entitlement = await membershipApi.getEntitlement(pool, tenant);
  if (!entitlement) {
    throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
  }
  if (entitlement.plan === 'free' && entitlement.primaryDistributorId?.toLowerCase() !== distId) {
    throw new AppError('FORBIDDEN', 403, 'Forbidden');
  }

  const distRes = await client.query<{
    id: string;
    name: string;
    status: string;
    minOrderAmount: number;
    deliveryFee: number;
    freeDeliveryThreshold: number | null;
  }>(
    `SELECT id::text, name, status,
            COALESCE(min_order_amount, 0)::int AS "minOrderAmount",
            COALESCE(delivery_fee, 0)::int AS "deliveryFee",
            free_delivery_threshold::int AS "freeDeliveryThreshold"
     FROM tenancy.distributors
     WHERE id = $1`,
    [distId],
  );
  const dist = distRes.rows[0];
  if (!dist || dist.status !== 'active') {
    throw new AppError('NOT_FOUND', 404, 'Resource not found');
  }

  // Merge duplicate productIds so stock checks cover total requested qty.
  const qtyByOffer = new Map<string, number>();
  for (const item of input.items) {
    const key = item.productId.toLowerCase();
    qtyByOffer.set(key, (qtyByOffer.get(key) ?? 0) + item.qty);
  }
  const offerIds = [...qtyByOffer.keys()];

  const offerRes = await client.query<OfferSnapshotRow>(
    `SELECT id::text, name, image_url AS "imageUrl",
            price_per_case::int AS "pricePerCase",
            stock_in_cases AS "stockInCases",
            min_order_qty AS "minOrderQty",
            units_per_case AS "unitsPerCase",
            available
     FROM catalog.distributor_products
     WHERE distributor_id = $1
       AND id = ANY($2::uuid[])
       AND is_published = true`,
    [distId, offerIds],
  );
  const offerMap = new Map(offerRes.rows.map((r) => [r.id.toLowerCase(), r]));

  let subtotal = 0;
  const lineItems: QuoteResult['items'] = [];
  for (const [offerId, qty] of qtyByOffer.entries()) {
    const offer = offerMap.get(offerId);
    if (!offer) {
      throw new AppError('NOT_FOUND', 404, 'Product offer not found');
    }
    if (!offer.available || offer.stockInCases < qty) {
      throw new AppError('VALIDATION_FAILED', 409, 'Insufficient stock');
    }
    if (qty < offer.minOrderQty) {
      throw new AppError('VALIDATION_FAILED', 422, 'Below minimum order quantity');
    }
    const lineTotal = offer.pricePerCase * qty;
    subtotal += lineTotal;
    lineItems.push({
      offerId: offer.id,
      name: offer.name,
      img: offer.imageUrl ?? '',
      unitPrice: offer.pricePerCase,
      unitsPerCarton: offer.unitsPerCase,
      qty,
      lineTotal,
    });
  }

  if (subtotal < dist.minOrderAmount) {
    throw new AppError('VALIDATION_FAILED', 422, 'Below distributor minimum order amount');
  }

  const discount = 0;
  const deliveryFee =
    dist.freeDeliveryThreshold !== null && subtotal >= dist.freeDeliveryThreshold
      ? 0
      : dist.deliveryFee;
  const total = Math.max(0, subtotal - discount + deliveryFee);

  return {
    distributorId: distId,
    distributorName: dist.name,
    subtotal,
    discount,
    deliveryFee,
    total,
    items: lineItems,
  };
}

export async function quoteCheckout(
  pool: pg.Pool,
  membershipApi: MembershipApi,
  tenant: TenantContext,
  input: QuoteInput,
): Promise<QuoteResult> {
  if (tenant.subjectType !== 'shopkeeper' || !tenant.shopkeeperId) {
    throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
  }
  return withTenant(pool, tenant, async ({ client }) => {
    const q = await computeQuoteInTx(pool, client, membershipApi, tenant, input);
    return {
      distributorId: q.distributorId,
      subtotal: q.subtotal,
      discount: q.discount,
      deliveryFee: q.deliveryFee,
      total: q.total,
      items: q.items,
    };
  });
}

export async function submitCheckout(
  pool: pg.Pool,
  membershipApi: MembershipApi,
  tenant: TenantContext,
  input: CheckoutInput,
  idempotencyKey: string,
): Promise<CheckoutResult> {
  if (tenant.subjectType !== 'shopkeeper' || !tenant.shopkeeperId) {
    throw new AppError('UNAUTHENTICATED', 401, 'Authentication required');
  }
  // No wallet debit or ledger transaction exists yet. Never mark such an order paid,
  // including in demo-backed environments, until that lifecycle is implemented.
  if (input.paymentMethod === 'wallet') {
    throw new AppError('SERVICE_UNAVAILABLE', 503, 'Wallet checkout is not available', {
      retryAfter: 60,
    });
  }
  const shopkeeperId = tenant.shopkeeperId;
  const requestHash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const replayScope = `A30:${shopkeeperId}`;

  return withTenant(pool, tenant, async ({ client }) => {
    const insertedKey = await client.query(
      `INSERT INTO platform.idempotency_keys (scope, subject_id, key, request_hash, created_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (scope, subject_id, key) DO NOTHING
       RETURNING key`,
      [replayScope, shopkeeperId, idempotencyKey, requestHash],
    );
    if (insertedKey.rowCount === 0) {
      const existing = await client.query<{
        request_hash: string;
        status_code: number | null;
        response: unknown;
      }>(
        `SELECT request_hash, status_code, response
         FROM platform.idempotency_keys
         WHERE scope = $1 AND subject_id = $2 AND key = $3`,
        [replayScope, shopkeeperId, idempotencyKey],
      );
      const row = existing.rows[0];
      if (!row || row.request_hash !== requestHash) {
        throw new AppError('VALIDATION_FAILED', 409, 'Idempotency key conflict');
      }
      if (row.status_code === 200 && row.response) {
        return row.response as CheckoutResult;
      }
      throw new AppError('VALIDATION_FAILED', 409, 'Checkout already in progress');
    }

    const quote = await computeQuoteInTx(pool, client, membershipApi, tenant, input);
    if (input.expectedTotal !== undefined && input.expectedTotal !== quote.total) {
      throw new AppError('VALIDATION_FAILED', 409, 'Order total changed; refresh quote');
    }

    const addrRes = await client.query<{ id: string; label: string; fullAddress: string }>(
      `SELECT id::text, label, full_address AS "fullAddress"
       FROM customers.addresses
       WHERE id = $1 AND shopkeeper_id = $2`,
      [input.addressId.toLowerCase(), shopkeeperId],
    );
    const addr = addrRes.rows[0];
    if (!addr) {
      throw new AppError('NOT_FOUND', 404, 'Address not found');
    }

    // Validate slot config & atomically reserve capacity.
    const cfgRes = await client.query<{
      days: Record<string, string[]>;
      capacityPerSlot: number;
      holidays: string[];
    }>(
      `SELECT days, capacity_per_slot AS "capacityPerSlot", holidays
       FROM delivery.slot_configs
       WHERE distributor_id = $1`,
      [quote.distributorId],
    );
    const capacity = cfgRes.rows[0]?.capacityPerSlot ?? 20;
    if (cfgRes.rows[0]) {
      const holidays = new Set(cfgRes.rows[0].holidays ?? []);
      if (holidays.has(input.deliveryDate)) {
        throw new AppError('VALIDATION_FAILED', 409, 'Delivery date is a holiday');
      }
      const d = new Date(`${input.deliveryDate}T00:00:00.000Z`);
      const persianDayIdx = String((d.getUTCDay() + 1) % 7);
      const allowedSlots = cfgRes.rows[0].days[persianDayIdx] ?? [];
      if (!allowedSlots.includes(input.deliverySlot)) {
        throw new AppError('VALIDATION_FAILED', 409, 'Selected delivery slot is unavailable');
      }
    }

    const slotRes = await client.query(
      `INSERT INTO delivery.slot_reservations (distributor_id, delivery_date, delivery_slot, reserved_count)
       VALUES ($1, $2::date, $3, 1)
       ON CONFLICT (distributor_id, delivery_date, delivery_slot) DO UPDATE
         SET reserved_count = delivery.slot_reservations.reserved_count + 1
       WHERE delivery.slot_reservations.reserved_count < $4
       RETURNING reserved_count`,
      [quote.distributorId, input.deliveryDate, input.deliverySlot, capacity],
    );
    if (slotRes.rowCount !== 1) {
      throw new AppError('VALIDATION_FAILED', 409, 'Delivery slot is full');
    }

    // Atomically decrement stock for each item.
    for (const item of quote.items) {
      const stockRes = await client.query(
        `UPDATE catalog.distributor_products
         SET stock_in_cases = stock_in_cases - $3,
             available = CASE WHEN stock_in_cases - $3 <= 0 THEN false ELSE available END,
             updated_at = now()
         WHERE distributor_id = $1
           AND id = $2
           AND is_published = true
           AND available = true
           AND stock_in_cases >= $3
         RETURNING id`,
        [quote.distributorId, item.offerId, item.qty],
      );
      if (stockRes.rowCount !== 1) {
        throw new AppError('VALIDATION_FAILED', 409, 'Insufficient stock');
      }
    }

    const orderId = randomUUID();
    const orderNumber = `ORD-${Date.now().toString().slice(-6)}-${orderId.slice(0, 4).toUpperCase()}`;
    const initialStatus = input.paymentMethod === 'gateway' ? 'awaiting_payment' : 'pending';
    const createdAt = new Date().toISOString();

    await client.query(
      `INSERT INTO ordering.orders (
         id, distributor_id, shop_id, shopkeeper_id, number, status,
         delivery_date, delivery_slot, instructions, created_at,
         distributor_name, subtotal, discount, delivery_fee, total, address_label,
         address_id, coupon_code, payment_method
       ) VALUES ($1, $2, $3, $3, $4, $5, $6::date, $7, $8, $9::timestamptz, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
      [
        orderId,
        quote.distributorId,
        shopkeeperId,
        orderNumber,
        initialStatus,
        input.deliveryDate,
        input.deliverySlot,
        input.instructions ?? null,
        createdAt,
        quote.distributorName,
        quote.subtotal,
        quote.discount,
        quote.deliveryFee,
        quote.total,
        addr.fullAddress || addr.label,
        addr.id,
        input.couponCode ?? null,
        input.paymentMethod,
      ],
    );

    const orderItems: AppOrder['items'] = [];
    for (const item of quote.items) {
      const itemId = randomUUID();
      await client.query(
        `INSERT INTO ordering.order_items (
           id, distributor_id, order_id, name, qty, units_per_carton, unit_price, image_url, offer_id
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          itemId,
          quote.distributorId,
          orderId,
          item.name,
          item.qty,
          item.unitsPerCarton,
          item.unitPrice,
          item.img || null,
          item.offerId,
        ],
      );
      orderItems.push({
        id: itemId,
        name: item.name,
        price: item.unitPrice,
        img: item.img,
        unitsPerCarton: item.unitsPerCarton,
        qty: item.qty,
      });
    }

    const paymentId = randomUUID();
    const paymentStatus = initialStatus === 'pending' ? 'paid' : 'pending';
    await client.query(
      `INSERT INTO payment.payments (
         id, shopkeeper_id, kind, order_id, amount, status, provider, idempotency_key, paid_at, created_at, updated_at
       ) VALUES ($1, $2, 'order', $3, $4, $5, 'mock', $6, $7, now(), now())`,
      [
        paymentId,
        shopkeeperId,
        orderId,
        quote.total,
        paymentStatus,
        idempotencyKey,
        paymentStatus === 'paid' ? createdAt : null,
      ],
    );

    const response: CheckoutResult = {
      order: {
        id: orderId,
        number: orderNumber,
        status: initialStatus,
        clientStatus: toClientStatus(initialStatus),
        createdAt,
        deliveryDate: input.deliveryDate,
        deliverySlot: input.deliverySlot,
        subtotal: quote.subtotal,
        discount: quote.discount,
        deliveryFee: quote.deliveryFee,
        total: quote.total,
        distributorId: quote.distributorId,
        distributorName: quote.distributorName,
        addressLabel: addr.fullAddress || addr.label,
        items: orderItems,
      },
      payment: {
        id: paymentId,
        amount: quote.total,
        status: paymentStatus,
      },
    };

    await client.query(
      `UPDATE platform.idempotency_keys
       SET status_code = 200, response = $4::jsonb
       WHERE scope = $1 AND subject_id = $2 AND key = $3 AND request_hash = $5`,
      [replayScope, shopkeeperId, idempotencyKey, JSON.stringify(response), requestHash],
    );

    return response;
  });
}
