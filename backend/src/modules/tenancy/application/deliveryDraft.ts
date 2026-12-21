import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';

export interface DeliveryDraftInput {
  revision: number;
  deliveryMinutes: number;
  deliveryFee: number;
  minimumBasket: number;
}
interface Row {
  delivery_minutes: number;
  delivery_fee: string;
  minimum_basket: string;
  revision: number;
}
const invalid = () => new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
export function parseDeliveryDraft(value: unknown): DeliveryDraftInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid();
  const v = value as Record<string, unknown>;
  const keys = ['revision', 'deliveryMinutes', 'deliveryFee', 'minimumBasket'];
  if (Object.keys(v).length !== keys.length || Object.keys(v).some((key) => !keys.includes(key)))
    throw invalid();
  for (const key of keys)
    if (typeof v[key] !== 'number' || !Number.isSafeInteger(v[key]) || (v[key] as number) < 0)
      throw invalid();
  if (
    (v['revision'] as number) > 2147483646 ||
    (v['deliveryMinutes'] as number) < 1 ||
    (v['deliveryMinutes'] as number) > 1440
  )
    throw invalid();
  return {
    revision: v['revision'] as number,
    deliveryMinutes: v['deliveryMinutes'] as number,
    deliveryFee: v['deliveryFee'] as number,
    minimumBasket: v['minimumBasket'] as number,
  };
}
function toDraft(row: Row): DeliveryDraftInput {
  const draft = {
    revision: row.revision,
    deliveryMinutes: row.delivery_minutes,
    deliveryFee: Number(row.delivery_fee),
    minimumBasket: Number(row.minimum_basket),
  };
  if (!Number.isSafeInteger(draft.deliveryFee) || !Number.isSafeInteger(draft.minimumBasket))
    throw new AppError('INTERNAL', 500, 'Invalid delivery draft');
  return draft;
}
export async function getDeliveryDraft(
  pool: pg.Pool,
  tenant: TenantContext,
  id: string,
): Promise<DeliveryDraftInput | null> {
  const rows = await withTenant(
    pool,
    tenant,
    async ({ client }) =>
      (
        await client.query<Row>(
          'SELECT delivery_minutes, delivery_fee, minimum_basket, revision FROM tenancy.distributor_delivery_drafts WHERE distributor_id = $1',
          [id],
        )
      ).rows,
  );
  return rows[0] ? toDraft(rows[0]) : null;
}
export async function saveDeliveryDraft(
  client: pg.PoolClient,
  id: string,
  draft: DeliveryDraftInput,
): Promise<DeliveryDraftInput> {
  const previous = (
    await client.query<Row>(
      'SELECT delivery_minutes, delivery_fee, minimum_basket, revision FROM tenancy.distributor_delivery_drafts WHERE distributor_id = $1 FOR UPDATE',
      [id],
    )
  ).rows[0];
  if ((previous?.revision ?? 0) !== draft.revision)
    throw new AppError('VALIDATION_FAILED', 409, 'Delivery draft changed; reload before saving');
  const rows = previous
    ? await client.query<Row>(
        `UPDATE tenancy.distributor_delivery_drafts SET delivery_minutes = $2, delivery_fee = $3, minimum_basket = $4, revision = revision + 1, updated_at = now() WHERE distributor_id = $1 RETURNING delivery_minutes, delivery_fee, minimum_basket, revision`,
        [id, draft.deliveryMinutes, draft.deliveryFee, draft.minimumBasket],
      )
    : await client.query<Row>(
        `INSERT INTO tenancy.distributor_delivery_drafts (distributor_id, delivery_minutes, delivery_fee, minimum_basket) VALUES ($1,$2,$3,$4) RETURNING delivery_minutes, delivery_fee, minimum_basket, revision`,
        [id, draft.deliveryMinutes, draft.deliveryFee, draft.minimumBasket],
      );
  return toDraft(rows.rows[0]!);
}
