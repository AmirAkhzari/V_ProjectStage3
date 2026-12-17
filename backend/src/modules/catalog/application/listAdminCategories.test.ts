import { describe, expect, it } from 'vitest';
import { readCategoryPage } from './listAdminCategories.js';

describe('B18 category pagination', () => {
  it('accepts default and canonical cursor parameters', () => {
    expect(readCategoryPage({})).toEqual({ limit: 500, after: null });
    expect(readCategoryPage({ limit: '1', after: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' })).toEqual(
      {
        limit: 1,
        after: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      },
    );
  });
  it.each([
    { limit: '0' },
    { limit: '01' },
    { limit: '501' },
    { limit: ['1', '2'] },
    { after: '' },
    { after: 'bad' },
    { other: 'x' },
    null,
  ])('rejects invalid query %s', (query) => {
    expect(() => readCategoryPage(query)).toThrow();
  });
});
