/**
 * Pure planning rules only: this module does not authorize, lock, persist, audit,
 * or publish anything. Callers must obtain a complete, tenant-scoped view under
 * transaction locks and independently validate all snapshot fields.
 */
export type OfferState =
  | { kind: 'none' }
  | { kind: 'legacy_conflict' }
  | { kind: 'managed'; offerId: string; version: number; published: boolean };

type VersionedDrafts = {
  productRevision: number;
  stockRevision: number;
};
type PublishRequest = {
  action: 'publish';
  expectedDrafts: VersionedDrafts;
  currentDrafts: VersionedDrafts;
  productActive: boolean;
  categoryMapping: 'missing' | 'ambiguous' | 'matched';
  expectedOfferVersion: number | null;
};
type UnpublishRequest = { action: 'unpublish'; expectedOfferVersion: number };
type Request = PublishRequest | UnpublishRequest;
export type PublicationPlan =
  | {
      kind: 'blocked';
      reason: 'legacy_conflict' | 'stale' | 'inactive_product' | 'category' | 'not_managed';
    }
  | { kind: 'create' }
  | { kind: 'update'; offerId: string }
  | { kind: 'unpublish'; offerId: string }
  | { kind: 'already_unpublished'; offerId: string };

/** State must report a legacy conflict even if a managed row also exists. */
export function planPublication(state: OfferState, request: Request): PublicationPlan {
  if (state.kind === 'legacy_conflict') return { kind: 'blocked', reason: 'legacy_conflict' };
  if (request.action === 'unpublish') {
    if (state.kind !== 'managed') return { kind: 'blocked', reason: 'not_managed' };
    if (state.version !== request.expectedOfferVersion) return { kind: 'blocked', reason: 'stale' };
    return { kind: state.published ? 'unpublish' : 'already_unpublished', offerId: state.offerId };
  }
  if (
    request.expectedDrafts.productRevision !== request.currentDrafts.productRevision ||
    request.expectedDrafts.stockRevision !== request.currentDrafts.stockRevision ||
    (state.kind === 'none'
      ? request.expectedOfferVersion !== null
      : request.expectedOfferVersion !== state.version)
  )
    return { kind: 'blocked', reason: 'stale' };
  if (!request.productActive) return { kind: 'blocked', reason: 'inactive_product' };
  if (request.categoryMapping !== 'matched') return { kind: 'blocked', reason: 'category' };
  return state.kind === 'none' ? { kind: 'create' } : { kind: 'update', offerId: state.offerId };
}
