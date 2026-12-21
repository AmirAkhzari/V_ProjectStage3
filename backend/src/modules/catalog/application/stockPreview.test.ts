import { describe, expect, it } from 'vitest';
import { stockPreview, type StockPreviewSource } from './stockPreview.js';
const base: StockPreviewSource = {
  product_revision: 4,
  product_active: true,
  product_price: '1000',
  product_original: '1500',
  price_override: null,
  available: true,
  cartons_left: 2,
  revision: 3,
  category_matches: '1',
};
describe('non-binding stock preview', () => {
  it('uses override precedence and valid compare price', () => {
    expect(stockPreview(base)).toEqual({
      productRevision: 4,
      stockRevision: 3,
      productActive: true,
      effectivePrice: 1000,
      compareAtPrice: 1500,
      available: true,
      categoryMapping: 'matched',
    });
    expect(stockPreview({ ...base, price_override: '1700' })).toEqual({
      productRevision: 4,
      stockRevision: 3,
      productActive: true,
      effectivePrice: 1700,
      available: true,
      categoryMapping: 'matched',
    });
  });
  it('reports stock and mapping facts without deciding publication', () => {
    expect(
      stockPreview({ ...base, cartons_left: 0, product_active: false, category_matches: '0' }),
    ).toMatchObject({ available: false, productActive: false, categoryMapping: 'missing' });
    expect(stockPreview({ ...base, available: false, category_matches: '2' })).toMatchObject({
      available: false,
      categoryMapping: 'ambiguous',
    });
  });
  it('rejects malformed database money or counts', () => {
    for (const change of [
      { product_price: '0' },
      { price_override: '9007199254740992' },
      { product_original: '-1' },
      { category_matches: '-1' },
    ])
      expect(() => stockPreview({ ...base, ...change })).toThrow();
  });
});
