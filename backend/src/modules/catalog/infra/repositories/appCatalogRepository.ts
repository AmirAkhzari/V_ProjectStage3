import type pg from 'pg';

/**
 * Hard safety cap for A19 catalog offers until paginated/filtered catalog
 * endpoints arrive in a later slice.
 */
export const CATALOG_OFFER_LIMIT = 1000;

export interface CatalogOfferRow {
  id: string;
  name: string;
  size: string | null;
  image_url: string | null;
  brand: string | null;
  sku: string | null;
  price_per_case: string | number;
  compare_at_price: string | number | null;
  stock_in_cases: number;
  min_order_qty: number;
  units_per_case: number;
  available: boolean;
  sub_category: string | null;
  category_name: string | null;
  category_sort: number | null;
}

export async function findActiveDistributorId(
  client: pg.PoolClient,
  distributorId: string,
): Promise<string | null> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id::text AS id
     FROM tenancy.distributors
     WHERE id = $1 AND status = 'active'`,
    [distributorId],
  );
  return rows[0]?.id ?? null;
}

export async function setCatalogRlsScope(
  client: pg.PoolClient,
  scope: 'all' | 'primary',
  primaryDistributorId: string | null,
): Promise<void> {
  if (scope === 'all') {
    await client.query('SELECT set_config($1, $2, true)', ['app.catalog_scope', 'all']);
    return;
  }
  await client.query('SELECT set_config($1, $2, true), set_config($3, $4, true)', [
    'app.catalog_scope',
    'primary',
    'app.primary_distributor_id',
    primaryDistributorId,
  ]);
}

export async function listPublishedDistributorOffers(
  client: pg.PoolClient,
  distributorId: string,
): Promise<CatalogOfferRow[]> {
  const { rows } = await client.query<CatalogOfferRow>(
    `SELECT
       dp.id::text AS id,
       dp.name,
       dp.size,
       dp.image_url,
       dp.brand,
       dp.sku,
       dp.price_per_case,
       dp.compare_at_price,
       dp.stock_in_cases,
       dp.min_order_qty,
       dp.units_per_case,
       dp.available,
       dp.sub_category,
       c.name AS category_name,
       c.sort AS category_sort
     FROM catalog.distributor_products dp
     LEFT JOIN catalog.categories c ON c.id = dp.category_id
     WHERE dp.distributor_id = $1
       AND dp.is_published = true
     ORDER BY c.sort ASC NULLS LAST, c.name ASC NULLS LAST, dp.name ASC, dp.id ASC
     LIMIT $2`,
    [distributorId, CATALOG_OFFER_LIMIT],
  );
  return rows;
}
