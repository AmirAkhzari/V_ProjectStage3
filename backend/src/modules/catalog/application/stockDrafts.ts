import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import { stockPreview, type StockPreviewSource } from './stockPreview.js';

const uuid = z
  .string()
  .uuid()
  .transform((id) => id.toLowerCase());
const patchSchema = z
  .object({
    productId: uuid,
    revision: z.number().int().min(0).max(2147483646),
    available: z.boolean().optional(),
    priceOverride: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable().optional(),
    cartonsLeft: z.number().int().min(0).max(2147483647).optional(),
  })
  .strict()
  .refine(
    (p) =>
      p.available !== undefined || p.priceOverride !== undefined || p.cartonsLeft !== undefined,
  );
export type StockPatch = z.infer<typeof patchSchema>;
export function readStockPatches(body: unknown): StockPatch[] {
  const parsed = z.array(patchSchema).min(1).max(100).safeParse(body);
  if (!parsed.success || new Set(parsed.data.map((v) => v.productId)).size !== parsed.data.length)
    throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
  return parsed.data.sort((a, b) => a.productId.localeCompare(b.productId));
}
function distributorOf(tenant: TenantContext): string {
  if (tenant.subjectType !== 'staff' || !tenant.distributorId || tenant.isPlatform)
    throw new AppError('FORBIDDEN', 403, 'Select a distributor scope');
  return tenant.distributorId;
}
interface Row {
  distributor_id: string;
  product_id: string;
  available: boolean;
  price_override: string | null;
  cartons_left: number;
  revision: number;
}
function view(row: Row) {
  const price = row.price_override === null ? undefined : Number(row.price_override);
  if (price !== undefined && !Number.isSafeInteger(price))
    throw new AppError('INTERNAL', 500, 'Invalid stock price');
  return {
    distributorId: row.distributor_id,
    productId: row.product_id,
    available: row.available,
    ...(price === undefined ? {} : { priceOverride: price }),
    cartonsLeft: row.cartons_left,
    revision: row.revision,
  };
}
const cols =
  'distributor_id::text, product_id::text, available, price_override, cartons_left, revision';
export async function listStockDrafts(
  pool: pg.Pool,
  tenant: TenantContext,
  page: { limit: number; after: string | null },
) {
  const distributorId = distributorOf(tenant);
  const rows = await withTenant(
    pool,
    tenant,
    async ({ client }) =>
      (
        await client.query<Row & StockPreviewSource>(
          `SELECT s.distributor_id::text, s.product_id::text, s.available, s.price_override,
                  s.cartons_left, s.revision, p.revision AS product_revision,
                  p.active AS product_active, p.price AS product_price, p.original AS product_original,
                  COALESCE(c.matches, 0)::text AS category_matches
             FROM catalog.stock_drafts s
             JOIN catalog.products p ON p.id = s.product_id
             LEFT JOIN (SELECT name, count(*) AS matches FROM catalog.categories GROUP BY name) c
               ON c.name = p.category
            WHERE s.distributor_id = $1 AND ($2::uuid IS NULL OR s.product_id > $2::uuid)
            ORDER BY s.product_id LIMIT $3`,
          [distributorId, page.after, page.limit + 1],
        )
      ).rows,
  );
  const hasMore = rows.length > page.limit;
  const items = rows
    .slice(0, page.limit)
    .map((row) => ({ ...view(row), preview: stockPreview(row) }));
  return { items, hasMore, nextAfter: hasMore ? items[items.length - 1]!.productId : null };
}
/** Every batch is atomic. Ordered row locks + revisions prevent cross-request lost updates. */
export async function updateStockDrafts(
  pool: pg.Pool,
  tenant: TenantContext,
  patches: StockPatch[],
  actor: { id: string; role: string; ip: string },
) {
  const distributorId = distributorOf(tenant);
  return withTenant(pool, tenant, async ({ client }) => {
    const items = [];
    for (const patch of patches) {
      // Product RLS permits only global or own-tenant masters; a foreign id is indistinguishable from missing.
      const product = await client.query('SELECT id FROM catalog.products WHERE id = $1', [
        patch.productId,
      ]);
      if (!product.rowCount) throw new AppError('NOT_FOUND', 404, 'Resource not found');
      const before = (
        await client.query<Row>(
          `SELECT ${cols} FROM catalog.stock_drafts WHERE distributor_id = $1 AND product_id = $2 FOR UPDATE`,
          [distributorId, patch.productId],
        )
      ).rows[0];
      if ((before?.revision ?? 0) !== patch.revision)
        throw new AppError('VALIDATION_FAILED', 409, 'Stock changed; reload before saving');
      const available = patch.available ?? before?.available ?? false;
      const price =
        patch.priceOverride !== undefined ? patch.priceOverride : (before?.price_override ?? null);
      const cartons = patch.cartonsLeft ?? before?.cartons_left ?? 0;
      let row: Row | undefined;
      if (!before) {
        row = (
          await client.query<Row>(
            `INSERT INTO catalog.stock_drafts (distributor_id, product_id, available, price_override, cartons_left) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING ${cols}`,
            [distributorId, patch.productId, available, price, cartons],
          )
        ).rows[0];
      } else {
        row = (
          await client.query<Row>(
            `UPDATE catalog.stock_drafts SET available=$3, price_override=$4, cartons_left=$5, revision=revision+1, updated_at=now() WHERE distributor_id=$1 AND product_id=$2 RETURNING ${cols}`,
            [distributorId, patch.productId, available, price, cartons],
          )
        ).rows[0];
      }
      if (!row) throw new AppError('VALIDATION_FAILED', 409, 'Stock changed; reload before saving');
      const after = view(row);
      await client.query(
        `INSERT INTO platform.audit_log (id, at, actor_type, actor_id, actor_name, distributor_id, action, entity, entity_id, data, ip)
        VALUES ($1, now(), 'staff', $2, $3, $4, 'stock_draft_updated', 'stock_draft', $5, $6, $7)`,
        [
          randomUUID(),
          actor.id,
          actor.role,
          distributorId,
          patch.productId,
          JSON.stringify({ before: before ? view(before) : null, after }),
          actor.ip,
        ],
      );
      items.push(after);
    }
    return { items };
  });
}
