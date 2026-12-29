import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';

export interface CatalogPublicationItem {
  productId: string;
  offerId: string | null;
  offerRevision: number | null;
  published: boolean;
  legacyConflict: boolean;
}

export async function listPublications(
  pool: pg.Pool,
  tenant: TenantContext,
): Promise<{ items: CatalogPublicationItem[] }> {
  if (tenant.subjectType !== 'staff' || tenant.isPlatform !== false || !tenant.distributorId) {
    throw new AppError('FORBIDDEN', 403, 'Forbidden');
  }
  const distributorId = tenant.distributorId.toLowerCase();
  return withTenant(pool, tenant, async ({ client }) => {
    const { rows: managedRows } = await client.query<{
      productId: string;
      offerId: string;
      offerRevision: number;
      published: boolean;
    }>(
      `SELECT
         m.product_id::text AS "productId",
         m.offer_id::text AS "offerId",
         m.revision AS "offerRevision",
         dp.is_published AS published
       FROM catalog.managed_offers m
       JOIN catalog.distributor_products dp
         ON dp.id = m.offer_id
        AND dp.distributor_id = m.distributor_id
        AND dp.product_id = m.product_id
       WHERE m.distributor_id = $1`,
      [distributorId],
    );

    const { rows: offerCounts } = await client.query<{
      productId: string;
      offerCount: number;
    }>(
      `SELECT product_id::text AS "productId", COUNT(*)::int AS "offerCount"
       FROM catalog.distributor_products
       WHERE distributor_id = $1 AND product_id IS NOT NULL
       GROUP BY product_id`,
      [distributorId],
    );

    const managedByProduct = new Map(managedRows.map((r) => [r.productId, r]));
    const items: CatalogPublicationItem[] = [];
    const seen = new Set<string>();

    for (const row of offerCounts) {
      seen.add(row.productId);
      const managed = managedByProduct.get(row.productId);
      if (!managed) {
        items.push({
          productId: row.productId,
          offerId: null,
          offerRevision: null,
          published: false,
          legacyConflict: true,
        });
      } else {
        items.push({
          productId: row.productId,
          offerId: managed.offerId,
          offerRevision: managed.offerRevision,
          published: managed.published,
          legacyConflict: row.offerCount > 1,
        });
      }
    }

    for (const managed of managedRows) {
      if (seen.has(managed.productId)) continue;
      items.push({
        productId: managed.productId,
        offerId: managed.offerId,
        offerRevision: managed.offerRevision,
        published: managed.published,
        legacyConflict: false,
      });
    }

    return { items };
  });
}
