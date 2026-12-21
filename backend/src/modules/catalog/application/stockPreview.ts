import { AppError } from '../../../platform/http/errors.js';

/** A non-binding preview of a draft; it is never evidence that a live offer exists. */
export interface StockPreviewSource {
  product_revision: number;
  product_active: boolean;
  product_price: string;
  product_original: string | null;
  price_override: string | null;
  available: boolean;
  cartons_left: number;
  revision: number;
  category_matches: string;
}
export function stockPreview(source: StockPreviewSource) {
  const price = Number(source.price_override ?? source.product_price);
  const original = source.product_original === null ? null : Number(source.product_original);
  const categoryMatches = Number(source.category_matches);
  if (
    !Number.isSafeInteger(price) ||
    price <= 0 ||
    (original !== null && (!Number.isSafeInteger(original) || original <= 0)) ||
    !Number.isSafeInteger(categoryMatches) ||
    categoryMatches < 0
  )
    throw new AppError('INTERNAL', 500, 'Invalid stock preview');
  return {
    productRevision: source.product_revision,
    stockRevision: source.revision,
    productActive: source.product_active,
    effectivePrice: price,
    ...(original !== null && original > price ? { compareAtPrice: original } : {}),
    available: source.available && source.cartons_left > 0,
    categoryMapping:
      categoryMatches === 0 ? 'missing' : categoryMatches === 1 ? 'matched' : 'ambiguous',
  } as const;
}
