import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import { isSafeAppUrl } from '../../../platform/settings/appConfig.js';
import type { ShopkeeperEntitlement } from '../../membership/api.js';
import {
  findActiveDistributorId,
  listPublishedDistributorOffers,
  setCatalogRlsScope,
  type CatalogOfferRow,
} from '../infra/repositories/appCatalogRepository.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AppCatalogProduct {
  id: string;
  name: string;
  size: string;
  img: string;
  brand: string;
  sku: string;
  price: number;
  original?: number;
  disc?: number;
  category: string;
  subCategory: string;
  unitsPerCarton: number;
  minOrderQty: number;
  available: boolean;
}

export interface AppCatalogResponse {
  products: AppCatalogProduct[];
  categories: string[];
}

export interface MembershipEntitlementReader {
  getEntitlement(pool: pg.Pool, tenant: TenantContext): Promise<ShopkeeperEntitlement | null>;
}

/** Normalises a distributor id path parameter; returns null for non-UUID inputs so callers get uniform 404. */
export function readCatalogDistributorId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return UUID.test(trimmed) ? trimmed : null;
}

function parsePositiveSafeInt(raw: string | number, field: string): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new AppError('INTERNAL', 500, `Invalid catalog ${field}`);
  }
  return value;
}

export function mapOfferRowToProduct(row: CatalogOfferRow): AppCatalogProduct {
  const price = parsePositiveSafeInt(row.price_per_case, 'price_per_case');
  const category = row.category_name ?? '';
  const img = row.image_url !== null && isSafeAppUrl(row.image_url) ? row.image_url : '';

  const product: AppCatalogProduct = {
    id: row.id,
    name: row.name,
    size: row.size ?? '',
    img,
    brand: row.brand ?? '',
    sku: row.sku ?? '',
    price,
    category,
    subCategory: row.sub_category ?? category,
    unitsPerCarton: row.units_per_case,
    minOrderQty: row.min_order_qty,
    available: row.available && row.stock_in_cases > 0,
  };

  if (row.compare_at_price !== null) {
    const original = parsePositiveSafeInt(row.compare_at_price, 'compare_at_price');
    if (original > price) {
      product.original = original;
      product.disc = Math.round(((original - price) / original) * 100);
    }
  }

  return product;
}

export function mapOfferRowsToCatalog(rows: readonly CatalogOfferRow[]): AppCatalogResponse {
  const products = rows.map(mapOfferRowToProduct);
  const categoriesSet = new Set<string>();
  for (const row of rows) {
    if (row.category_name !== null && row.category_name.length > 0) {
      categoriesSet.add(row.category_name);
    }
  }
  return {
    products,
    categories: [...categoriesSet],
  };
}

export async function getAppCatalog(
  pool: pg.Pool,
  membership: MembershipEntitlementReader,
  tenant: TenantContext,
  distributorId: string,
): Promise<AppCatalogResponse> {
  // (1) Missing or blocked shopkeeper -> uniform 404 (matches A18).
  const entitlement = await membership.getEntitlement(pool, tenant);
  if (entitlement === null) {
    throw new AppError('NOT_FOUND', 404, 'Resource not found');
  }

  // (2) Free plan gate BEFORE probing distributor existence (no existence oracle).
  if (
    entitlement.plan === 'free' &&
    (entitlement.primaryDistributorId === null ||
      distributorId !== entitlement.primaryDistributorId)
  ) {
    throw new AppError('MARKETPLACE_REQUIRES_PRO', 403, 'Marketplace requires the pro plan');
  }

  return withTenant(pool, tenant, async ({ client }) => {
    // (3) Missing or inactive distributor -> uniform 404.
    const activeId = await findActiveDistributorId(client, distributorId);
    if (activeId === null) {
      throw new AppError('NOT_FOUND', 404, 'Resource not found');
    }

    // (4) Set transaction-local RLS GUCs strictly from verified DB entitlement before reading offers.
    if (entitlement.plan === 'pro') {
      await setCatalogRlsScope(client, 'all', null);
    } else {
      await setCatalogRlsScope(client, 'primary', entitlement.primaryDistributorId);
    }

    const rows = await listPublishedDistributorOffers(client, distributorId);
    return mapOfferRowsToCatalog(rows);
  });
}
