import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import { PgIdempotencyStore } from '../../../platform/http/idempotencyPg.js';
import { isSafeAppUrl } from '../../../platform/settings/appConfig.js';

const label = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((s) => !/\p{Cc}/u.test(s));
const positiveInteger = z.number().int().positive().max(2147483647);
const money = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const inputSchema = z
  .object({
    name: label,
    brand: label,
    sku: label,
    category: label,
    subCategory: label,
    size: label,
    img: z.string().refine(isSafeAppUrl),
    description: z.string().trim().max(4000).optional(),
    price: money,
    original: money.optional(),
    unitsPerCarton: positiveInteger,
    minOrderQty: positiveInteger,
    active: z.boolean(),
  })
  .strict()
  .refine((v) => v.original === undefined || v.original > v.price);
export type ProductInput = z.infer<typeof inputSchema>;
export function readProductInput(body: unknown): ProductInput {
  const result = inputSchema.safeParse(body);
  if (!result.success)
    throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
  return result.data;
}

interface Row {
  id: string;
  owner_distributor_id: string | null;
  name: string;
  brand: string;
  sku: string;
  category: string;
  sub_category: string;
  size: string;
  image_url: string;
  description: string | null;
  price: string;
  original: string | null;
  units_per_case: number;
  min_order_qty: number;
  active: boolean;
  created_at: Date;
  revision: number;
}
const columns = `id::text, owner_distributor_id::text, name, brand, sku, category, sub_category, size,
  image_url, description, price, original, units_per_case, min_order_qty, active, created_at, revision`;
function product(row: Row) {
  const price = Number(row.price);
  const original = row.original === null ? undefined : Number(row.original);
  if (!Number.isSafeInteger(price) || (original !== undefined && !Number.isSafeInteger(original)))
    throw new AppError('INTERNAL', 500, 'Invalid product price');
  return {
    id: row.id,
    ownerDistributorId: row.owner_distributor_id,
    name: row.name,
    brand: row.brand,
    sku: row.sku,
    category: row.category,
    subCategory: row.sub_category,
    size: row.size,
    img: row.image_url,
    ...(row.description === null ? {} : { description: row.description }),
    price,
    ...(original === undefined
      ? {}
      : { original, disc: Math.round(((original - price) / original) * 100) }),
    unitsPerCarton: row.units_per_case,
    minOrderQty: row.min_order_qty,
    active: row.active,
    createdAt: row.created_at.toISOString(),
    revision: row.revision,
  };
}
export async function listProducts(
  pool: pg.Pool,
  tenant: TenantContext,
  page: { limit: number; after: string | null },
) {
  const rows = await withTenant(
    pool,
    tenant,
    async ({ client }) =>
      (
        await client.query<Row>(
          `SELECT ${columns} FROM catalog.products WHERE ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2`,
          [page.after, page.limit + 1],
        )
      ).rows,
  );
  const hasMore = rows.length > page.limit;
  const items = rows.slice(0, page.limit).map(product);
  return { items, hasMore, nextAfter: hasMore ? items[items.length - 1]!.id : null };
}
export async function getProduct(pool: pg.Pool, tenant: TenantContext, id: string) {
  return withTenant(pool, tenant, async ({ client }) => {
    const { rows } = await client.query<Row>(
      `SELECT ${columns} FROM catalog.products WHERE id = $1`,
      [id],
    );
    return rows[0] ? product(rows[0]) : null;
  });
}

/** Create and audit atomically; key scope includes tenant so switching scope cannot replay a foreign product. */
export async function createProduct(
  pool: pg.Pool,
  tenant: TenantContext,
  input: ProductInput,
  key: string,
  actor: { id: string; role: string; ip: string },
) {
  if (tenant.subjectType !== 'staff' || (!tenant.isPlatform && !tenant.distributorId))
    throw new AppError('FORBIDDEN', 403, 'Forbidden');
  const scope = `B13:${tenant.isPlatform ? 'platform' : tenant.distributorId}`;
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const store = new PgIdempotencyStore(pool);
  const claim = await withTenant(pool, tenant, (tx) =>
    store.claim(scope, actor.id, key, hash, tx.client),
  );
  if (claim.status === 'completed') {
    if (claim.record.requestHash !== hash)
      throw new AppError(
        'IDEMPOTENCY_KEY_REUSE',
        422,
        'Idempotency key was reused with a different body',
      );
    return claim.record.response;
  }
  if (claim.status === 'in_progress')
    throw new AppError('IDEMPOTENCY_IN_PROGRESS', 409, 'Request with this key is in progress', {
      retryAfter: claim.retryAfter,
    });
  try {
    return await withTenant(pool, tenant, async ({ client }) => {
      const { rows } = await client.query<Row>(
        `INSERT INTO catalog.products
        (owner_distributor_id, name, brand, sku, category, sub_category, size, image_url, description, price, original, units_per_case, min_order_qty, active)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING ${columns}`,
        [
          tenant.isPlatform ? null : tenant.distributorId,
          input.name,
          input.brand,
          input.sku,
          input.category,
          input.subCategory,
          input.size,
          input.img,
          input.description ?? null,
          input.price,
          input.original ?? null,
          input.unitsPerCarton,
          input.minOrderQty,
          input.active,
        ],
      );
      const result = product(rows[0]!);
      await client.query(
        `INSERT INTO platform.audit_log (id, at, actor_type, actor_id, actor_name, distributor_id, action, entity, entity_id, data, ip)
        VALUES ($1, now(), 'staff', $2, $3, $4, 'product_created', 'product', $5, $6, $7)`,
        [
          randomUUID(),
          actor.id,
          actor.role,
          result.ownerDistributorId,
          result.id,
          JSON.stringify({ name: result.name, ownerDistributorId: result.ownerDistributorId }),
          actor.ip,
        ],
      );
      await store.complete(
        scope,
        actor.id,
        key,
        { requestHash: hash, statusCode: 200, response: result },
        client,
      );
      return result;
    });
  } catch (error) {
    await withTenant(pool, tenant, (tx) => store.abandon(scope, actor.id, key, tx.client)).catch(
      () => {},
    );
    throw error;
  }
}

export function readProductUpdate(body: unknown): { input: ProductInput; revision: number } {
  if (typeof body !== 'object' || body === null || Array.isArray(body))
    throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
  const { revision, ...fields } = body as Record<string, unknown>;
  if (
    typeof revision !== 'number' ||
    !Number.isInteger(revision) ||
    revision < 1 ||
    revision > 2147483646
  )
    throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
  return { input: readProductInput(fields), revision };
}

/** Lock before comparing revisions. A stale PUT cannot silently overwrite a newer edit. */
export async function updateProduct(
  pool: pg.Pool,
  tenant: TenantContext,
  id: string,
  input: ProductInput,
  revision: number,
  actor: { id: string; role: string; ip: string },
) {
  if (tenant.subjectType !== 'staff' || (!tenant.isPlatform && !tenant.distributorId))
    throw new AppError('FORBIDDEN', 403, 'Forbidden');
  return withTenant(pool, tenant, async ({ client }) => {
    const before = (
      await client.query<Row>(`SELECT ${columns} FROM catalog.products WHERE id = $1 FOR UPDATE`, [
        id,
      ])
    ).rows[0];
    if (!before) throw new AppError('NOT_FOUND', 404, 'Resource not found');
    if (before.revision !== revision)
      throw new AppError('VALIDATION_FAILED', 409, 'Product changed; reload before saving');
    const params = [
      id,
      input.name,
      input.brand,
      input.sku,
      input.category,
      input.subCategory,
      input.size,
      input.img,
      input.description ?? null,
      input.price,
      input.original ?? null,
      input.unitsPerCarton,
      input.minOrderQty,
      input.active,
    ];
    const result = await client.query<Row>(
      `UPDATE catalog.products SET name=$2, brand=$3, sku=$4, category=$5, sub_category=$6, size=$7, image_url=$8, description=$9, price=$10, original=$11, units_per_case=$12, min_order_qty=$13, active=$14, revision=revision+1 WHERE id=$1 RETURNING ${columns}`,
      params,
    );
    if (!result.rows[0]) throw new AppError('NOT_FOUND', 404, 'Resource not found');
    const updated = product(result.rows[0]);
    await client.query(
      `INSERT INTO platform.audit_log (id, at, actor_type, actor_id, actor_name, distributor_id, action, entity, entity_id, data, ip)
      VALUES ($1, now(), 'staff', $2, $3, $4, 'product_updated', 'product', $5, $6, $7)`,
      [
        randomUUID(),
        actor.id,
        actor.role,
        updated.ownerDistributorId,
        updated.id,
        JSON.stringify({ before: product(before), after: updated }),
        actor.ip,
      ],
    );
    return updated;
  });
}
