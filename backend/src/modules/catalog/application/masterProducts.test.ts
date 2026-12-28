import { describe, expect, it } from 'vitest';
import { readProductInput, readProductUpdate } from './masterProducts.js';

const valid = {
  name: 'Tea',
  brand: 'A',
  sku: 'S',
  category: 'Drinks',
  subCategory: 'Tea',
  size: '500g',
  img: '/tea.png',
  price: 1000,
  original: 1200,
  unitsPerCarton: 12,
  minOrderQty: 1,
  active: true,
};
describe('master product validation', () => {
  it('normalizes a valid product', () =>
    expect(readProductInput({ ...valid, name: ' Tea ' }).name).toBe('Tea'));
  it.each([
    { price: 0 },
    { price: 1.5 },
    { price: Number.MAX_SAFE_INTEGER + 1 },
    { original: 999 },
    { img: '//evil' },
    { img: 'javascript:alert(1)' },
    { unitsPerCarton: 0 },
    { ownerDistributorId: 'x' },
    { name: '\n' },
  ])('rejects %s', (patch) => {
    expect(() => readProductInput({ ...valid, ...patch })).toThrow();
  });
});

describe('master product revision validation', () => {
  it('requires a positive integer revision and preserves the strict input shape', () => {
    expect(readProductUpdate({ ...valid, revision: 1 }).revision).toBe(1);
    for (const revision of [undefined, 0, -1, 1.5, '1', 2147483647])
      expect(() => readProductUpdate({ ...valid, revision })).toThrow();
    expect(() => readProductUpdate({ ...valid, revision: 1, ownerDistributorId: 'x' })).toThrow();
  });
});
