import { describe, expect, it } from 'vitest';
import { planPublication, type OfferState } from './publicationPlan.js';

const draft = { productRevision: 2, stockRevision: 3 };
const publish = {
  action: 'publish',
  expectedDrafts: draft,
  currentDrafts: draft,
  productActive: true,
  categoryMapping: 'matched',
  expectedOfferVersion: null,
} as const;
const managed = { kind: 'managed', offerId: 'offer-1', version: 5, published: true } as const;

describe('publication planning rules (no persistence)', () => {
  it('requires an explicit action and preserves managed identity across updates and unpublish/republish', () => {
    expect(planPublication({ kind: 'none' }, publish)).toEqual({ kind: 'create' });
    expect(planPublication(managed, { ...publish, expectedOfferVersion: 5 })).toEqual({
      kind: 'update',
      offerId: 'offer-1',
    });
    expect(planPublication(managed, { action: 'unpublish', expectedOfferVersion: 5 })).toEqual({
      kind: 'unpublish',
      offerId: 'offer-1',
    });
    const hidden: OfferState = { ...managed, published: false };
    expect(planPublication(hidden, { action: 'unpublish', expectedOfferVersion: 5 })).toEqual({
      kind: 'already_unpublished',
      offerId: 'offer-1',
    });
    expect(planPublication(hidden, { ...publish, expectedOfferVersion: 5 })).toEqual({
      kind: 'update',
      offerId: 'offer-1',
    });
  });
  it('never adopts a legacy offer, including when the proposed request is stale', () => {
    expect(planPublication({ kind: 'legacy_conflict' }, publish)).toEqual({
      kind: 'blocked',
      reason: 'legacy_conflict',
    });
    expect(
      planPublication(
        { kind: 'legacy_conflict' },
        { action: 'unpublish', expectedOfferVersion: 1 },
      ),
    ).toEqual({ kind: 'blocked', reason: 'legacy_conflict' });
    expect(
      planPublication({ kind: 'none' }, { action: 'unpublish', expectedOfferVersion: 1 }),
    ).toEqual({ kind: 'blocked', reason: 'not_managed' });
  });
  it('rejects stale product, stock and offer versions, including a conflicting initial creation', () => {
    for (const currentDrafts of [
      { ...draft, productRevision: 3 },
      { ...draft, stockRevision: 4 },
    ])
      expect(planPublication({ kind: 'none' }, { ...publish, currentDrafts })).toEqual({
        kind: 'blocked',
        reason: 'stale',
      });
    expect(planPublication(managed, publish)).toEqual({ kind: 'blocked', reason: 'stale' });
    expect(planPublication({ kind: 'none' }, { ...publish, expectedOfferVersion: 5 })).toEqual({
      kind: 'blocked',
      reason: 'stale',
    });
    expect(planPublication(managed, { action: 'unpublish', expectedOfferVersion: 4 })).toEqual({
      kind: 'blocked',
      reason: 'stale',
    });
  });
  it('blocks publishing inactive products and unresolved categories but permits hiding', () => {
    expect(planPublication({ kind: 'none' }, { ...publish, productActive: false })).toEqual({
      kind: 'blocked',
      reason: 'inactive_product',
    });
    for (const categoryMapping of ['missing', 'ambiguous'] as const)
      expect(planPublication({ kind: 'none' }, { ...publish, categoryMapping })).toEqual({
        kind: 'blocked',
        reason: 'category',
      });
    expect(planPublication(managed, { action: 'unpublish', expectedOfferVersion: 5 })).toEqual({
      kind: 'unpublish',
      offerId: 'offer-1',
    });
  });
});
