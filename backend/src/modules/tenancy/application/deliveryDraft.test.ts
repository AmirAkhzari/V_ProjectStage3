import { describe, expect, it } from 'vitest';
import { parseDeliveryDraft } from './deliveryDraft.js';
const draft = { revision: 0, deliveryMinutes: 45, deliveryFee: 0, minimumBasket: 1000 };
describe('delivery draft validation', () => {
  it('accepts integer draft values including a free delivery fee', () => {
    expect(parseDeliveryDraft(draft)).toEqual(draft);
  });
  it('rejects missing, unknown, negative, noninteger and out-of-range values', () => {
    for (const value of [
      null,
      {},
      { ...draft, revision: -1 },
      { ...draft, revision: 2147483647 },
      { ...draft, deliveryMinutes: 0 },
      { ...draft, deliveryMinutes: 1441 },
      { ...draft, deliveryFee: -1 },
      { ...draft, minimumBasket: 0.5 },
      { ...draft, deliveryFee: Number.MAX_SAFE_INTEGER + 1 },
      { ...draft, status: 'active' },
    ])
      expect(() => parseDeliveryDraft(value)).toThrow();
  });
});
