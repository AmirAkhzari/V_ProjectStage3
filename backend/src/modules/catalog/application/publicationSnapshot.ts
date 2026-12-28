import { z } from 'zod';
import { isSafeAppUrl } from '../../../platform/settings/appConfig.js';

// This builds an in-memory candidate only. It does not select/lock rows, authorize,
// establish category uniqueness, persist, audit, or enable a publication route.
// A future transaction must load complete category matches and tenant-scoped draft
// rows directly from the database, lock/check their revisions, and validate again.
const id = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
const label = z
  .string()
  .min(1)
  .max(200)
  .refine((s) => s === s.trim() && !/\p{Cc}/u.test(s));
const positiveInt = z.number().int().min(1).max(2147483647);
const money = z
  .string()
  .regex(/^[1-9][0-9]*$/)
  .refine((s) => Number.isSafeInteger(Number(s)));
const input = z
  .object({
    distributorId: id,
    product: z
      .object({
        id,
        ownerDistributorId: id.nullable(),
        revision: positiveInt,
        active: z.boolean(),
        name: label,
        brand: label,
        sku: label,
        category: label,
        subCategory: label,
        size: label,
        imageUrl: z.string().refine(isSafeAppUrl),
        price: money,
        original: money.nullable(),
        unitsPerCase: positiveInt,
        minOrderQty: positiveInt,
      })
      .strict(),
    stock: z
      .object({
        distributorId: id,
        productId: id,
        revision: positiveInt,
        available: z.boolean(),
        cartonsLeft: z.number().int().min(0).max(2147483647),
        priceOverride: money.nullable(),
      })
      .strict(),
    categoryMatches: z.array(z.object({ id, name: label }).strict()),
  })
  .strict();

type Candidate = {
  name: string;
  brand: string;
  sku: string;
  size: string;
  imageUrl: string;
  categoryId: string;
  subCategory: string;
  pricePerCase: number;
  compareAtPrice: number | null;
  stockInCases: number;
  minOrderQty: number;
  unitsPerCase: number;
  available: boolean;
};
export type SnapshotResult =
  | { ok: false; reason: 'invalid' | 'scope' | 'inactive' | 'category' }
  | { ok: true; productRevision: number; stockRevision: number; candidate: Candidate };

export function buildPublicationSnapshot(raw: unknown): SnapshotResult {
  const parsed = input.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  const { distributorId, product, stock, categoryMatches } = parsed.data;
  const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (
    !sameId(stock.distributorId, distributorId) ||
    !sameId(stock.productId, product.id) ||
    (product.ownerDistributorId !== null && !sameId(product.ownerDistributorId, distributorId))
  )
    return { ok: false, reason: 'scope' };
  if (!product.active) return { ok: false, reason: 'inactive' };
  const categories = categoryMatches.filter((category) => category.name === product.category);
  if (categories.length !== 1) return { ok: false, reason: 'category' };
  const basePrice = Number(product.price);
  const original = product.original === null ? null : Number(product.original);
  if (original !== null && original <= basePrice) return { ok: false, reason: 'invalid' };
  const pricePerCase = Number(stock.priceOverride ?? product.price);
  return {
    ok: true,
    productRevision: product.revision,
    stockRevision: stock.revision,
    candidate: {
      name: product.name,
      brand: product.brand,
      sku: product.sku,
      size: product.size,
      imageUrl: product.imageUrl,
      categoryId: categories[0]!.id,
      subCategory: product.subCategory,
      pricePerCase,
      compareAtPrice: original !== null && original > pricePerCase ? original : null,
      stockInCases: stock.cartonsLeft,
      minOrderQty: product.minOrderQty,
      unitsPerCase: product.unitsPerCase,
      available: stock.available,
    },
  };
}
