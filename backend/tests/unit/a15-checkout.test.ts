import { describe, expect, it } from 'vitest';
import {
  IDEMPOTENCY_KEY_MAX,
  IDEMPOTENCY_KEY_MIN,
  readCheckoutIdempotencyKey,
} from '../../src/modules/membership/application/startSubscriptionCheckout.js';
import { toPaymentView } from '../../src/modules/payment/domain/payment.js';

describe('A15 Idempotency-Key', () => {
  it('accepts one value inside the contract range, trimmed by nobody (the key is opaque)', () => {
    expect(readCheckoutIdempotencyKey('x'.repeat(IDEMPOTENCY_KEY_MIN))).toHaveLength(
      IDEMPOTENCY_KEY_MIN,
    );
    expect(readCheckoutIdempotencyKey(' 0f8c1e6a-5b3d-4e2f-9a71-2c4d6e8f0a1b ')).toBe(
      ' 0f8c1e6a-5b3d-4e2f-9a71-2c4d6e8f0a1b ',
    );
    expect(readCheckoutIdempotencyKey('k'.repeat(IDEMPOTENCY_KEY_MAX))).toHaveLength(
      IDEMPOTENCY_KEY_MAX,
    );
  });

  it('refuses a missing, short, over-long, repeated or non-string key', () => {
    for (const value of [
      undefined,
      '',
      'x'.repeat(IDEMPOTENCY_KEY_MIN - 1),
      'x'.repeat(IDEMPOTENCY_KEY_MAX + 1),
      ['x'.repeat(IDEMPOTENCY_KEY_MIN), 'y'.repeat(IDEMPOTENCY_KEY_MIN)],
    ]) {
      expect(() => readCheckoutIdempotencyKey(value)).toThrowError(
        expect.objectContaining({ code: 'IDEMPOTENCY_KEY_REQUIRED', statusCode: 400 }),
      );
    }
  });
});

describe('A34 payment view', () => {
  const row = {
    id: '01000000-0000-4000-8000-000000000001',
    kind: 'subscription' as const,
    amount: 1_490_000,
    created_at: new Date('2026-11-21T10:00:00.000Z'),
  };

  it('maps the stored row to the app vocabulary and an ISO timestamp', () => {
    expect(toPaymentView({ ...row, status: 'paid' })).toEqual({
      id: '01000000-0000-4000-8000-000000000001',
      kind: 'subscription',
      amount: 1_490_000,
      status: 'success',
      createdAt: '2026-11-21T10:00:00.000Z',
    });
  });

  it("answers in the contract's status vocabulary, not the stored one", () => {
    // The frozen v1.2.0 PaymentStatus is pending/pending_verification/success/failed/expired; the
    // database says paid/cancelled, so those two are translated at the boundary.
    const statuses = (['pending', 'paid', 'failed', 'cancelled'] as const).map(
      (status) => toPaymentView({ ...row, status }).status,
    );
    expect(statuses).toEqual(['pending', 'success', 'failed', 'expired']);
  });
});
