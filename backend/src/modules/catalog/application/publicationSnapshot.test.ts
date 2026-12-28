import { describe, expect, it } from 'vitest';
import { buildPublicationSnapshot } from './publicationSnapshot.js';

const d = '02000000-0000-4000-8000-000000000001';
const p = '03000000-0000-4000-8000-000000000001';
const c = '04000000-0000-4000-8000-000000000001';
const source = {
  distributorId: d,
  product: {
    id: p,
    ownerDistributorId: d,
    revision: 3,
    active: true,
    name: 'Tea',
    brand: 'Brand',
    sku: 'SKU',
    category: 'Drinks',
    subCategory: 'Tea',
    size: '1kg',
    imageUrl: '/tea.png',
    price: '1000',
    original: '1500',
    unitsPerCase: 12,
    minOrderQty: 2,
  },
  stock: {
    distributorId: d,
    productId: p,
    revision: 4,
    available: true,
    cartonsLeft: 5,
    priceOverride: null,
  },
  categoryMatches: [{ id: c, name: 'Drinks' }],
};
describe('publication snapshot candidate (not connected to live offers)', () => {
  it('maps validated draft fields, revisions, and unique category without an offer ID', () => {
    expect(buildPublicationSnapshot(source)).toEqual({
      ok: true,
      productRevision: 3,
      stockRevision: 4,
      candidate: {
        name: 'Tea',
        brand: 'Brand',
        sku: 'SKU',
        size: '1kg',
        imageUrl: '/tea.png',
        categoryId: c,
        subCategory: 'Tea',
        pricePerCase: 1000,
        compareAtPrice: 1500,
        stockInCases: 5,
        minOrderQty: 2,
        unitsPerCase: 12,
        available: true,
      },
    });
  });
  it('uses override price and omits a compare price that would not exceed it', () => {
    const result = buildPublicationSnapshot({
      ...source,
      stock: { ...source.stock, priceOverride: '1600', cartonsLeft: 0 },
    });
    expect(result).toMatchObject({
      ok: true,
      candidate: { pricePerCase: 1600, compareAtPrice: null, stockInCases: 0 },
    });
    expect(
      buildPublicationSnapshot({
        ...source,
        product: { ...source.product, ownerDistributorId: null },
        stock: { ...source.stock, priceOverride: '1200' },
      }),
    ).toMatchObject({ ok: true, candidate: { pricePerCase: 1200, compareAtPrice: 1500 } });
  });
  it('rejects foreign draft and product scope, inactive masters, missing or ambiguous categories', () => {
    const other = '02000000-0000-4000-8000-000000000002';
    expect(
      buildPublicationSnapshot({ ...source, stock: { ...source.stock, distributorId: other } }),
    ).toEqual({ ok: false, reason: 'scope' });
    expect(
      buildPublicationSnapshot({
        ...source,
        product: { ...source.product, ownerDistributorId: other },
      }),
    ).toEqual({ ok: false, reason: 'scope' });
    expect(
      buildPublicationSnapshot({ ...source, stock: { ...source.stock, productId: other } }),
    ).toEqual({ ok: false, reason: 'scope' });
    expect(
      buildPublicationSnapshot({ ...source, product: { ...source.product, active: false } }),
    ).toEqual({ ok: false, reason: 'inactive' });
    for (const categoryMatches of [[], [source.categoryMatches[0], { id: p, name: 'Drinks' }]])
      expect(buildPublicationSnapshot({ ...source, categoryMatches })).toEqual({
        ok: false,
        reason: 'category',
      });
  });
  it('fails closed on unsafe fields, malformed money, untrusted extras and missing draft data', () => {
    for (const product of [
      { ...source.product, imageUrl: 'javascript:alert(1)' },
      { ...source.product, name: 'Bad\nname' },
      { ...source.product, original: '900' },
      { ...source.product, price: '9007199254740992' },
      { ...source.product, price: '1e3' },
    ])
      expect(buildPublicationSnapshot({ ...source, product })).toEqual({
        ok: false,
        reason: 'invalid',
      });
    expect(
      buildPublicationSnapshot({ ...source, stock: { ...source.stock, priceOverride: '0' } }),
    ).toEqual({ ok: false, reason: 'invalid' });
    expect(
      buildPublicationSnapshot({ ...source, stock: { ...source.stock, cartonsLeft: -1 } }),
    ).toEqual({ ok: false, reason: 'invalid' });
    expect(buildPublicationSnapshot({ ...source, isPublished: true })).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(buildPublicationSnapshot({ ...source, stock: null })).toEqual({
      ok: false,
      reason: 'invalid',
    });
  });
});
