import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AccessClaims } from '../../../platform/auth/jwt.js';
import type { SessionSnapshot } from '../../../platform/auth/sessionAuthority.js';
import { AppError } from '../../../platform/http/errors.js';
import { readIdempotencyKey } from '../../../platform/http/idempotency.js';
import { planPublication, type OfferState } from '../domain/publicationPlan.js';
import { authorizePublicationScope } from './publicationAccess.js';
import { buildPublicationSnapshot, type SnapshotResult } from './publicationSnapshot.js';

const id = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  .transform((v) => v.toLowerCase());
const version = z.number().int().min(1).max(2147483646);
const requestSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('publish'),
      distributorId: id,
      productId: id,
      productRevision: version,
      stockRevision: version,
      offerRevision: version.nullable(),
    })
    .strict(),
  z
    .object({
      action: z.literal('unpublish'),
      distributorId: id,
      productId: id,
      offerRevision: version,
    })
    .strict(),
]);
type Candidate = Extract<SnapshotResult, { ok: true }>['candidate'];
type Offer = { id: string; distributorId: string; productId: string; published: boolean };
type Managed = { offerId: string; distributorId: string; productId: string; revision: number };
export type LockedPublication = { offers: Offer[]; managed: Managed | null; snapshot: unknown };

/**
 * Not implemented by any production adapter. Implementations MUST isolate tenants;
 * lock all relevant drafts, offer and registry rows and serialize absent-row/legacy
 * conflict checks against every writer; load ALL same-pair offers, including hidden;
 * protect the category predicate; write changes and audit in the SAME transaction;
 * and roll back on any exception. The interface alone cannot enforce those properties.
 */
export interface PublicationTransaction {
  /** Reservation, mutation, audit and completion must share this transaction. */
  reserveReplay(input: {
    actorId: string;
    distributorId: string;
    key: string;
    requestHash: string;
  }): Promise<
    | { kind: 'new' }
    | { kind: 'existing'; requestHash: string; statusCode: number | null; response: unknown }
  >;
  completeReplay(input: {
    actorId: string;
    distributorId: string;
    key: string;
    requestHash: string;
    response: { offerId: string; status: 'published' | 'unpublished' };
  }): Promise<void>;
  loadForUpdate(distributorId: string, productId: string): Promise<LockedPublication>;
  create(input: {
    distributorId: string;
    productId: string;
    offerId: string;
    candidate: Candidate;
  }): Promise<void>;
  update(input: {
    distributorId: string;
    productId: string;
    offerId: string;
    expectedRevision: number;
    candidate: Candidate;
  }): Promise<void>;
  unpublish(input: {
    distributorId: string;
    productId: string;
    offerId: string;
    expectedRevision: number;
  }): Promise<void>;
  audit(input: {
    actorId: string;
    distributorId: string;
    productId: string;
    offerId: string;
    action: 'publish' | 'unpublish';
  }): Promise<void>;
}
export interface PublicationTransactionPort {
  transaction<T>(distributorId: string, fn: (tx: PublicationTransaction) => Promise<T>): Promise<T>;
}

const rowSchema = z
  .object({
    offers: z.array(
      z.object({ id, distributorId: id, productId: id, published: z.boolean() }).strict(),
    ),
    managed: z
      .object({
        offerId: id,
        distributorId: id,
        productId: id,
        revision: z.number().int().min(1).max(2147483647),
      })
      .strict()
      .nullable(),
    snapshot: z.unknown(),
  })
  .strict();
const snapshotIdentity = z
  .object({ distributorId: id, product: z.object({ id }).passthrough() })
  .passthrough();
function readOfferState(
  raw: LockedPublication,
  distributorId: string,
  productId: string,
): OfferState {
  const result = rowSchema.safeParse(raw);
  if (!result.success) return { kind: 'legacy_conflict' };
  const { offers, managed } = result.data;
  if (offers.some((v) => v.distributorId !== distributorId || v.productId !== productId))
    return { kind: 'legacy_conflict' };
  if (!managed) return offers.length === 0 ? { kind: 'none' } : { kind: 'legacy_conflict' };
  if (
    managed.distributorId !== distributorId ||
    managed.productId !== productId ||
    offers.length !== 1 ||
    offers[0]?.id !== managed.offerId
  )
    return { kind: 'legacy_conflict' };
  return {
    kind: 'managed',
    offerId: managed.offerId,
    version: managed.revision,
    published: offers[0].published,
  };
}
function conflict(): never {
  throw new AppError(
    'VALIDATION_FAILED',
    409,
    'Publication cannot proceed; reload or request review',
  );
}

/**
 * Unmounted orchestration only; no production-ready database permissions, fresh-session
 * guard, permission provisioning, production replay policy or HTTP route exists yet.
 * `claims` and `session` MUST be obtained from verified auth and a fresh authority.
 */
export async function executePublicationCommand(
  port: PublicationTransactionPort,
  principal: {
    claims: AccessClaims;
    session: SessionSnapshot;
    scopeHeader: string | string[] | undefined;
  },
  body: unknown,
  idempotencyKey: string,
): Promise<{ offerId: string; status: 'published' | 'unpublished' }> {
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success)
    throw new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
  const request = parsed.data;
  const key = readIdempotencyKey(idempotencyKey);
  const requestHash = createHash('sha256').update(JSON.stringify(request)).digest('hex');
  const distributorId = authorizePublicationScope(
    principal.claims,
    principal.session,
    principal.scopeHeader,
    request.distributorId,
  );
  return port.transaction(distributorId, async (tx) => {
    const replay = await tx.reserveReplay({
      actorId: principal.claims.sub,
      distributorId,
      key,
      requestHash,
    });
    if (replay.kind === 'existing') {
      if (replay.requestHash !== requestHash)
        throw new AppError(
          'IDEMPOTENCY_KEY_REUSE',
          422,
          'Idempotency key was reused with a different body',
        );
      if (replay.statusCode === null)
        throw new AppError('IDEMPOTENCY_IN_PROGRESS', 409, 'Request with this key is in progress');
      const saved = z
        .object({ offerId: id, status: z.enum(['published', 'unpublished']) })
        .strict()
        .safeParse(replay.response);
      if (
        replay.statusCode !== 200 ||
        !saved.success ||
        saved.data.status !== (request.action === 'publish' ? 'published' : 'unpublished')
      )
        throw new AppError('INTERNAL', 500, 'Invalid stored publication result');
      return saved.data;
    }
    const run = async (): Promise<{ offerId: string; status: 'published' | 'unpublished' }> => {
      const locked = await tx.loadForUpdate(distributorId, request.productId);
      const state = readOfferState(locked, distributorId, request.productId);
      if (state.kind === 'legacy_conflict') conflict();
      let plan;
      let candidate: Candidate | undefined;
      if (request.action === 'publish') {
        const identity = snapshotIdentity.safeParse(locked.snapshot);
        if (
          !identity.success ||
          identity.data.distributorId !== distributorId ||
          identity.data.product.id !== request.productId
        )
          conflict();
        const snapshot = buildPublicationSnapshot(locked.snapshot);
        if (!snapshot.ok) conflict();
        candidate = snapshot.candidate;
        plan = planPublication(state, {
          action: 'publish',
          expectedDrafts: {
            productRevision: request.productRevision,
            stockRevision: request.stockRevision,
          },
          currentDrafts: {
            productRevision: snapshot.productRevision,
            stockRevision: snapshot.stockRevision,
          },
          productActive: true,
          categoryMapping: 'matched',
          expectedOfferVersion: request.offerRevision,
        });
      } else {
        plan = planPublication(state, {
          action: 'unpublish',
          expectedOfferVersion: request.offerRevision,
        });
      }
      if (plan.kind === 'blocked') conflict();
      if (plan.kind === 'already_unpublished')
        return { offerId: plan.offerId, status: 'unpublished' };
      if (plan.kind === 'create') {
        if (!candidate) conflict();
        const offerId = randomUUID();
        await tx.create({ distributorId, productId: request.productId, offerId, candidate });
        await tx.audit({
          actorId: principal.claims.sub,
          distributorId,
          productId: request.productId,
          offerId,
          action: 'publish',
        });
        return { offerId, status: 'published' };
      }
      if (plan.kind === 'update') {
        if (!candidate || request.action !== 'publish' || request.offerRevision === null)
          conflict();
        await tx.update({
          distributorId,
          productId: request.productId,
          offerId: plan.offerId,
          expectedRevision: request.offerRevision,
          candidate,
        });
        await tx.audit({
          actorId: principal.claims.sub,
          distributorId,
          productId: request.productId,
          offerId: plan.offerId,
          action: 'publish',
        });
        return { offerId: plan.offerId, status: 'published' };
      }
      if (request.action !== 'unpublish') conflict();
      await tx.unpublish({
        distributorId,
        productId: request.productId,
        offerId: plan.offerId,
        expectedRevision: request.offerRevision,
      });
      await tx.audit({
        actorId: principal.claims.sub,
        distributorId,
        productId: request.productId,
        offerId: plan.offerId,
        action: 'unpublish',
      });
      return { offerId: plan.offerId, status: 'unpublished' };
    };
    const response = await run();
    await tx.completeReplay({
      actorId: principal.claims.sub,
      distributorId,
      key,
      requestHash,
      response,
    });
    return response;
  });
}
