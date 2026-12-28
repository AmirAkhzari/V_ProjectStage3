import { describe, expect, it } from 'vitest';
import { readStockPatches } from './stockDrafts.js';
const id = '03000000-0000-4000-8000-000000000001';
describe('stock draft patch validation', () => {
  it('accepts explicit price clearing and normalizes ids', () => {
    expect(readStockPatches([{ productId: id, revision: 0, priceOverride: null }])).toEqual([
      { productId: id, revision: 0, priceOverride: null },
    ]);
  });
  it('rejects invalid patches', () => {
    for (const patch of [
      [],
      [{ productId: id, revision: 0 }],
      [{ productId: id, revision: 0, cartonsLeft: -1 }],
      [{ productId: id, revision: 0, priceOverride: 0 }],
      [{ productId: id, revision: 0, isPublished: true }],
      [
        { productId: id, revision: 0, available: true },
        { productId: id, revision: 0, available: false },
      ],
    ])
      expect(() => readStockPatches(patch)).toThrow();
  });
});
