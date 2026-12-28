import { describe, expect, it } from 'vitest';
import { parseCityIds } from './distributorCities.js';
const one = '03000000-0000-4000-8000-000000000001';
const two = '03000000-0000-4000-8000-000000000002';
describe('distributor city assignment input', () => {
  it('accepts an empty set and normalizes order', () => {
    expect(parseCityIds({ cityIds: [] })).toEqual({ cityIds: [] });
    expect(parseCityIds({ cityIds: [two, one] })).toEqual({ cityIds: [one, two] });
  });
  it('rejects duplicate, unknown, or malformed input', () => {
    for (const value of [
      null,
      {},
      { cityIds: [one, one] },
      { cityIds: ['no'] },
      { cityIds: [], more: true },
      { cityIds: Array(501).fill(one) },
    ])
      expect(() => parseCityIds(value)).toThrow();
  });
});
