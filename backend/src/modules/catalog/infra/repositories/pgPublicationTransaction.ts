import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../../platform/db/tenant.js';
import {
  inspectRuntimeDbRole,
  type RuntimeDbRoleRow,
} from '../../../../platform/db/runtimeRole.js';
import { AppError } from '../../../../platform/http/errors.js';
import type {
  LockedPublication,
  PublicationTransaction,
  PublicationTransactionPort,
} from '../../application/publicationCommand.js';

/**
 * Unmounted adapter. Current runtime roles are deliberately denied access to the
 * managed registry and offer writes, so this CANNOT publish in production today.
 * Do not add grants or wire a route without a reviewed security/contract change.
 *
 * Coarse table locks are intentional: they block even non-cooperating writers
 * from inserting legacy offers or changing category predicates mid-transaction.
 * They also block unrelated writes and need operational review before rollout.
 */
export function pgPublicationTransaction(
  pool: pg.Pool,
  tenant: TenantContext,
): PublicationTransactionPort {
  if (
    tenant.subjectType !== 'staff' ||
    tenant.isPlatform !== false ||
    !tenant.distributorId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenant.distributorId)
  )
    throw new AppError('FORBIDDEN', 403, 'Forbidden');
  // Snapshot the authenticated scope: callers cannot mutate tenant after construction.
  const scope = tenant.distributorId.toLowerCase();
  return {
    async transaction<T>(
      distributorId: string,
      fn: (tx: PublicationTransaction) => Promise<T>,
    ): Promise<T> {
      if (distributorId !== scope) throw new AppError('FORBIDDEN', 403, 'Forbidden');
      return withTenant(
        pool,
        { subjectType: 'staff', distributorId: scope, isPlatform: false },
        async ({ client }) => {
          const role = await client.query<RuntimeDbRoleRow>(
            'SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user',
          );
          inspectRuntimeDbRole(role.rows[0], 'vproject_app');
          // Fixed global lock order; SHARE permits reads but blocks draft/category writes.
          await client.query('LOCK TABLE catalog.categories IN SHARE MODE');
          await client.query('LOCK TABLE catalog.products IN SHARE MODE');
          await client.query('LOCK TABLE catalog.stock_drafts IN SHARE MODE');
          await client.query('LOCK TABLE catalog.distributor_products IN SHARE ROW EXCLUSIVE MODE');
          await client.query('LOCK TABLE catalog.managed_offers IN SHARE ROW EXCLUSIVE MODE');
          let active = true;
          const assertScope = (id: string) => {
            if (!active) throw new Error('Publication transaction has ended');
            if (id !== scope) throw new AppError('FORBIDDEN', 403, 'Forbidden');
          };
          const conflict = () => {
            throw new AppError(
              'VALIDATION_FAILED',
              409,
              'Publication cannot proceed; reload or request review',
            );
          };
          const tx: PublicationTransaction = {
            async reserveReplay({ actorId, distributorId, key, requestHash }) {
              assertScope(distributorId);
              const replayScope = `CATPUB:${scope}`;
              await client.query("SELECT set_config('app.subject_id', $1, true)", [actorId]);
              const inserted = await client.query(
                `INSERT INTO platform.idempotency_keys (scope, subject_id, key, request_hash, created_at)
                VALUES ($1,$2,$3,$4,now()) ON CONFLICT (scope,subject_id,key) DO NOTHING RETURNING key`,
                [replayScope, actorId, key, requestHash],
              );
              if (inserted.rowCount === 1) return { kind: 'new' };
              const existing = await client.query<{
                request_hash: string;
                status_code: number | null;
                response: unknown;
              }>(
                'SELECT request_hash, status_code, response FROM platform.idempotency_keys WHERE scope=$1 AND subject_id=$2 AND key=$3',
                [replayScope, actorId, key],
              );
              const row = existing.rows[0];
              if (!row) throw new AppError('INTERNAL', 500, 'Invalid publication replay record');
              return {
                kind: 'existing',
                requestHash: row.request_hash,
                statusCode: row.status_code,
                response: row.response,
              };
            },
            async completeReplay({ actorId, distributorId, key, requestHash, response }) {
              assertScope(distributorId);
              await client.query("SELECT set_config('app.subject_id', $1, true)", [actorId]);
              const saved = await client.query(
                `UPDATE platform.idempotency_keys SET status_code=200, response=$5
                WHERE scope=$1 AND subject_id=$2 AND key=$3 AND request_hash=$4 AND status_code IS NULL RETURNING key`,
                [`CATPUB:${scope}`, actorId, key, requestHash, JSON.stringify(response)],
              );
              if (saved.rowCount !== 1)
                throw new AppError('INTERNAL', 500, 'Invalid publication replay record');
            },
            async loadForUpdate(distributorId, productId): Promise<LockedPublication> {
              assertScope(distributorId);
              const products = await client.query<{
                id: string;
                ownerDistributorId: string | null;
                revision: number;
                active: boolean;
                name: string;
                brand: string;
                sku: string;
                category: string;
                subCategory: string;
                size: string;
                imageUrl: string;
                price: string;
                original: string | null;
                unitsPerCase: number;
                minOrderQty: number;
              }>(
                `SELECT id::text, owner_distributor_id::text AS "ownerDistributorId", revision, active, name, brand, sku, category,
              sub_category AS "subCategory", size, image_url AS "imageUrl", price::text, original::text,
              units_per_case AS "unitsPerCase", min_order_qty AS "minOrderQty"
              FROM catalog.products WHERE id = $1 AND (owner_distributor_id IS NULL OR owner_distributor_id = $2)`,
                [productId, scope],
              );
              const stocks = await client.query<{
                distributorId: string;
                productId: string;
                revision: number;
                available: boolean;
                cartonsLeft: number;
                priceOverride: string | null;
              }>(
                `SELECT distributor_id::text AS "distributorId", product_id::text AS "productId", revision, available,
              cartons_left AS "cartonsLeft", price_override::text AS "priceOverride" FROM catalog.stock_drafts
              WHERE distributor_id = $1 AND product_id = $2`,
                [scope, productId],
              );
              const offers = await client.query<{
                id: string;
                distributorId: string;
                productId: string;
                published: boolean;
              }>(
                `SELECT id::text, distributor_id::text AS "distributorId", product_id::text AS "productId", is_published AS published
              FROM catalog.distributor_products WHERE distributor_id = $1 AND product_id = $2 ORDER BY id LIMIT 2`,
                [scope, productId],
              );
              const managed = await client.query<{
                offerId: string;
                distributorId: string;
                productId: string;
                revision: number;
              }>(
                `SELECT offer_id::text AS "offerId", distributor_id::text AS "distributorId", product_id::text AS "productId", revision
              FROM catalog.managed_offers WHERE distributor_id = $1 AND product_id = $2`,
                [scope, productId],
              );
              const product = products.rows[0];
              const categories = product
                ? await client.query<{ id: string; name: string }>(
                    'SELECT id::text, name FROM catalog.categories WHERE name = $1 ORDER BY id LIMIT 2',
                    [product.category],
                  )
                : { rows: [] };
              return {
                offers: offers.rows,
                managed: managed.rows[0] ?? null,
                snapshot:
                  product && stocks.rows[0]
                    ? {
                        distributorId: scope,
                        product,
                        stock: stocks.rows[0],
                        categoryMatches: categories.rows,
                      }
                    : null,
              };
            },
            async create({ distributorId, productId, offerId, candidate }) {
              assertScope(distributorId);
              await client.query(
                `INSERT INTO catalog.distributor_products
              (id, distributor_id, product_id, name, brand, sku, size, image_url, category_id, sub_category, price_per_case, compare_at_price, stock_in_cases, min_order_qty, units_per_case, available, is_published)
              VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,true)`,
                [
                  offerId,
                  scope,
                  productId,
                  candidate.name,
                  candidate.brand,
                  candidate.sku,
                  candidate.size,
                  candidate.imageUrl,
                  candidate.categoryId,
                  candidate.subCategory,
                  candidate.pricePerCase,
                  candidate.compareAtPrice,
                  candidate.stockInCases,
                  candidate.minOrderQty,
                  candidate.unitsPerCase,
                  candidate.available,
                ],
              );
              await client.query(
                'INSERT INTO catalog.managed_offers (distributor_id, product_id, offer_id) VALUES ($1,$2,$3)',
                [scope, productId, offerId],
              );
            },
            async update({ distributorId, productId, offerId, expectedRevision, candidate }) {
              assertScope(distributorId);
              const managed = await client.query(
                'UPDATE catalog.managed_offers SET revision = revision + 1 WHERE distributor_id = $1 AND product_id = $2 AND offer_id = $3 AND revision = $4 RETURNING offer_id',
                [scope, productId, offerId, expectedRevision],
              );
              if (managed.rowCount !== 1) conflict();
              const offer = await client.query(
                `UPDATE catalog.distributor_products SET name=$4, brand=$5, sku=$6, size=$7, image_url=$8, category_id=$9, sub_category=$10, price_per_case=$11, compare_at_price=$12, stock_in_cases=$13, min_order_qty=$14, units_per_case=$15, available=$16, is_published=true, updated_at=now()
              WHERE distributor_id=$1 AND product_id=$2 AND id=$3 RETURNING id`,
                [
                  scope,
                  productId,
                  offerId,
                  candidate.name,
                  candidate.brand,
                  candidate.sku,
                  candidate.size,
                  candidate.imageUrl,
                  candidate.categoryId,
                  candidate.subCategory,
                  candidate.pricePerCase,
                  candidate.compareAtPrice,
                  candidate.stockInCases,
                  candidate.minOrderQty,
                  candidate.unitsPerCase,
                  candidate.available,
                ],
              );
              if (offer.rowCount !== 1) conflict();
            },
            async unpublish({ distributorId, productId, offerId, expectedRevision }) {
              assertScope(distributorId);
              const managed = await client.query(
                'UPDATE catalog.managed_offers SET revision = revision + 1 WHERE distributor_id=$1 AND product_id=$2 AND offer_id=$3 AND revision=$4 RETURNING offer_id',
                [scope, productId, offerId, expectedRevision],
              );
              if (managed.rowCount !== 1) conflict();
              const offer = await client.query(
                'UPDATE catalog.distributor_products SET is_published=false, updated_at=now() WHERE distributor_id=$1 AND product_id=$2 AND id=$3 AND is_published=true RETURNING id',
                [scope, productId, offerId],
              );
              if (offer.rowCount !== 1) conflict();
            },
            async audit({ actorId, distributorId, productId, offerId, action }) {
              assertScope(distributorId);
              await client.query(
                `INSERT INTO platform.audit_log (id, at, actor_type, actor_id, actor_name, distributor_id, action, entity, entity_id, data, ip)
              VALUES ($1,now(),'staff',$2,'staff',$3,$4,'distributor_product',$5,$6,NULL)`,
                [
                  randomUUID(),
                  actorId,
                  scope,
                  action === 'publish' ? 'catalog_offer_published' : 'catalog_offer_unpublished',
                  offerId,
                  JSON.stringify({ productId }),
                ],
              );
            },
          };
          try {
            return await fn(tx);
          } finally {
            // A retained adapter must never use this pooled client after the transaction ends.
            active = false;
          }
        },
      );
    },
  };
}
