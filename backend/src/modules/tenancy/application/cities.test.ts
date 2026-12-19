import { describe, expect, it } from 'vitest';
import { parseCity, parseCityPage } from './cities.js';
describe('city input', () => {
  it('trims names and validates pagination', () => {
    expect(parseCity({ name: '  Tehran  ' })).toBe('Tehran');
    expect(parseCityPage({})).toEqual({ limit: 500, after: null });
    expect(parseCityPage({ limit: '1', after: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' })).toEqual({
      limit: 1,
      after: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    });
  });
  it('rejects invalid names and pagination', () => {
    for (const input of [null, [], {}, { name: '  ' }, { name: 'x\ny' }, { name: 'x', other: 1 }])
      expect(() => parseCity(input)).toThrow();
    for (const query of [
      null,
      { limit: '0' },
      { limit: '01' },
      { limit: '501' },
      { after: 'no' },
      { extra: 'x' },
    ])
      expect(() => parseCityPage(query)).toThrow();
  });
});
