import { describe, expect, it } from 'vitest';
import type { AccessClaims } from '../../../platform/auth/jwt.js';
import type { SessionSnapshot } from '../../../platform/auth/sessionAuthority.js';
import { PUBLICATION_PERMISSION } from './publicationAccess.js';
import {
  executePublicationCommand as executeRaw,
  type LockedPublication,
  type PublicationTransactionPort,
} from './publicationCommand.js';

let keyNumber = 0;
function executePublicationCommand(
  ...args: [
    Parameters<typeof executeRaw>[0],
    Parameters<typeof executeRaw>[1],
    Parameters<typeof executeRaw>[2],
  ]
) {
  return executeRaw(...args, `unit-publication-key-${++keyNumber}`);
}

const d = '02000000-0000-4000-8000-000000000001';
const p = '03000000-0000-4000-8000-000000000001';
const c = '04000000-0000-4000-8000-000000000001';
const other = '02000000-0000-4000-8000-000000000002';
const claims: AccessClaims = { sub: 'staff', typ: 'staff', sid: 'sid', sv: 1 };
const session: SessionSnapshot = {
  sid: 'sid',
  accountId: 'staff',
  typ: 'staff',
  familyId: 'f',
  sessionVersion: 1,
  accountStatus: 'active',
  revokedAt: null,
  distributorId: d,
  staffRole: 'distributor_admin',
  permissions: [PUBLICATION_PERMISSION],
  mustChangePassword: false,
};
const principal = { claims, session, scopeHeader: undefined };
const draft = {
  distributorId: d,
  product: {
    id: p,
    ownerDistributorId: d,
    revision: 1,
    active: true,
    name: 'Tea',
    brand: 'Brand',
    sku: 'SKU',
    category: 'Drinks',
    subCategory: 'Tea',
    size: '1kg',
    imageUrl: '/tea.png',
    price: '1000',
    original: null,
    unitsPerCase: 12,
    minOrderQty: 1,
  },
  stock: {
    distributorId: d,
    productId: p,
    revision: 1,
    available: true,
    cartonsLeft: 5,
    priceOverride: null,
  },
  categoryMatches: [{ id: c, name: 'Drinks' }],
};
const publish = {
  action: 'publish',
  distributorId: d,
  productId: p,
  productRevision: 1,
  stockRevision: 1,
  offerRevision: null,
};
type Data = {
  locked: LockedPublication;
  price: number | null;
  audits: string[];
  replays: Record<string, { requestHash: string; statusCode: number | null; response: unknown }>;
};
function fake(initial: LockedPublication) {
  let data: Data = { locked: structuredClone(initial), price: null, audits: [], replays: {} };
  let failAudit = false;
  let transactions = 0;
  const port: PublicationTransactionPort = {
    async transaction(_distributorId, fn) {
      transactions += 1;
      const next = structuredClone(data);
      const result = await fn({
        reserveReplay: async ({ actorId, distributorId, key, requestHash }) => {
          const lookup = `${actorId}:${distributorId}:${key}`;
          const record = next.replays[lookup];
          if (record) return { kind: 'existing', ...record };
          next.replays[lookup] = { requestHash, statusCode: null, response: null };
          return { kind: 'new' };
        },
        completeReplay: async ({ actorId, distributorId, key, requestHash, response }) => {
          next.replays[`${actorId}:${distributorId}:${key}`] = {
            requestHash,
            statusCode: 200,
            response,
          };
        },
        loadForUpdate: async () => next.locked,
        create: async ({ distributorId, productId, offerId, candidate }) => {
          next.locked.offers = [{ id: offerId, distributorId, productId, published: true }];
          next.locked.managed = { offerId, distributorId, productId, revision: 1 };
          next.price = candidate.pricePerCase;
        },
        update: async ({ offerId, candidate, expectedRevision }) => {
          if (
            next.locked.managed?.offerId !== offerId ||
            next.locked.managed.revision !== expectedRevision
          )
            throw new Error('stale');
          next.locked.managed.revision += 1;
          next.locked.offers[0]!.published = true;
          next.price = candidate.pricePerCase;
        },
        unpublish: async ({ offerId, expectedRevision }) => {
          if (
            next.locked.managed?.offerId !== offerId ||
            next.locked.managed.revision !== expectedRevision
          )
            throw new Error('stale');
          next.locked.managed.revision += 1;
          next.locked.offers[0]!.published = false;
        },
        audit: async ({ action }) => {
          if (failAudit) throw new Error('audit unavailable');
          next.audits.push(action);
        },
      });
      data = next;
      return result;
    },
  };
  return {
    port,
    read: () => structuredClone(data),
    setFailAudit: (value: boolean) => {
      failAudit = value;
    },
    transactions: () => transactions,
    editDraft: () => {
      data.locked.snapshot = {
        ...draft,
        product: { ...draft.product, price: '2000', revision: 2 },
      };
    },
  };
}
const empty = (): LockedPublication => ({ offers: [], managed: null, snapshot: draft });

describe('unmounted publication command with a fake transactional port', () => {
  it('creates, updates explicitly, unpublishes, and republishes with the same offer ID', async () => {
    const f = fake(empty());
    const first = await executePublicationCommand(f.port, principal, publish);
    expect(first.status).toBe('published');
    expect(f.read().price).toBe(1000);
    f.editDraft();
    expect(f.read().price).toBe(1000);
    await expect(executePublicationCommand(f.port, principal, publish)).rejects.toMatchObject({
      statusCode: 409,
    });
    const update = await executePublicationCommand(f.port, principal, {
      ...publish,
      productRevision: 2,
      offerRevision: 1,
    });
    expect(update.offerId).toBe(first.offerId);
    expect(f.read().price).toBe(2000);
    expect(
      await executePublicationCommand(f.port, principal, {
        action: 'unpublish',
        distributorId: d,
        productId: p,
        offerRevision: 2,
      }),
    ).toEqual({ offerId: first.offerId, status: 'unpublished' });
    expect(f.read().locked.offers[0]?.published).toBe(false);
    const again = await executePublicationCommand(f.port, principal, {
      ...publish,
      productRevision: 2,
      offerRevision: 3,
    });
    expect(again.offerId).toBe(first.offerId);
    expect(f.read().audits).toEqual(['publish', 'publish', 'unpublish', 'publish']);
  });
  it('rejects legacy and inconsistent offer state, even if hidden', async () => {
    const legacy = { id: c, distributorId: d, productId: p, published: false };
    for (const locked of [
      { ...empty(), offers: [legacy] },
      {
        ...empty(),
        offers: [legacy, legacy],
        managed: { offerId: c, distributorId: d, productId: p, revision: 1 },
      },
      {
        ...empty(),
        offers: [legacy],
        managed: { offerId: c, distributorId: other, productId: p, revision: 1 },
      },
    ]) {
      const f = fake(locked);
      await expect(executePublicationCommand(f.port, principal, publish)).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(f.read().audits).toEqual([]);
    }
  });
  it('rejects wrong or invalid draft data and client-supplied offer fields', async () => {
    for (const snapshot of [
      { ...draft, product: { ...draft.product, id: other } },
      { ...draft, product: { ...draft.product, active: false } },
      { ...draft, categoryMatches: [] },
    ]) {
      const f = fake({ ...empty(), snapshot });
      await expect(executePublicationCommand(f.port, principal, publish)).rejects.toMatchObject({
        statusCode: 409,
      });
    }
    const f = fake(empty());
    await expect(
      executePublicationCommand(f.port, principal, { ...publish, price: 1 }),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(f.transactions()).toBe(0);
  });
  it('rejects missing capability or foreign scope before opening a transaction', async () => {
    const f = fake(empty());
    await expect(
      executePublicationCommand(
        f.port,
        { ...principal, session: { ...session, permissions: ['stock.manage'] } },
        publish,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expect(
      executePublicationCommand(f.port, principal, { ...publish, distributorId: other }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(f.transactions()).toBe(0);
  });
  it('does not commit the fake transaction when audit fails', async () => {
    const f = fake(empty());
    f.setFailAudit(true);
    await expect(executePublicationCommand(f.port, principal, publish)).rejects.toThrow(
      'audit unavailable',
    );
    expect(f.read()).toEqual({ locked: empty(), price: null, audits: [], replays: {} });
  });
  it('replays the same successful key, rejects changed body and rechecks authorization', async () => {
    const f = fake(empty());
    const key = 'same-publication-key-0001';
    const first = await executeRaw(f.port, principal, publish, key);
    f.editDraft();
    expect(await executeRaw(f.port, principal, publish, key)).toEqual(first);
    await expect(
      executeRaw(f.port, principal, { ...publish, productRevision: 2 }, key),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSE', statusCode: 422 });
    await expect(
      executeRaw(f.port, { ...principal, session: { ...session, permissions: [] } }, publish, key),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(f.read().audits).toEqual(['publish']);
  });
  it('rolls back a reservation when audit fails so the same key can be retried', async () => {
    const f = fake(empty());
    const key = 'failed-publication-key-0001';
    f.setFailAudit(true);
    await expect(executeRaw(f.port, principal, publish, key)).rejects.toThrow('audit unavailable');
    expect(f.read().replays).toEqual({});
    f.setFailAudit(false);
    expect((await executeRaw(f.port, principal, publish, key)).status).toBe('published');
  });
  it('replays the original result, not a claim that the offer remains currently published', async () => {
    const f = fake(empty());
    const key = 'previous-publication-key-0001';
    const first = await executeRaw(f.port, principal, publish, key);
    await executeRaw(
      f.port,
      principal,
      { action: 'unpublish', distributorId: d, productId: p, offerRevision: 1 },
      'unpublish-publication-key-001',
    );
    expect(f.read().locked.offers[0]?.published).toBe(false);
    expect(await executeRaw(f.port, principal, publish, key)).toEqual(first);
    expect(f.read().locked.offers[0]?.published).toBe(false);
    expect(f.read().audits).toEqual(['publish', 'unpublish']);
  });
});
