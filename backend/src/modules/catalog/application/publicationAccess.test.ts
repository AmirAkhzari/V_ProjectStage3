import { describe, expect, it } from 'vitest';
import type { AccessClaims } from '../../../platform/auth/jwt.js';
import type { SessionSnapshot } from '../../../platform/auth/sessionAuthority.js';
import { authorizePublicationScope, PUBLICATION_PERMISSION } from './publicationAccess.js';
const own = '02000000-0000-4000-8000-000000000001';
const other = '02000000-0000-4000-8000-000000000002';
const token: AccessClaims = { sub: 'staff-1', typ: 'staff', sid: 'sid-1', sv: 4 };
const da: SessionSnapshot = {
  sid: 'sid-1',
  accountId: 'staff-1',
  typ: 'staff',
  familyId: 'family',
  sessionVersion: 4,
  accountStatus: 'active',
  revokedAt: null,
  distributorId: own,
  staffRole: 'distributor_admin',
  permissions: [PUBLICATION_PERMISSION],
  mustChangePassword: false,
};
const sa: SessionSnapshot = { ...da, staffRole: 'super_admin', distributorId: null };
const denies = (
  claims: AccessClaims,
  session: SessionSnapshot,
  scope: string | string[] | undefined,
  target: string,
) => {
  expect(() => authorizePublicationScope(claims, session, scope, target)).toThrow(
    expect.objectContaining({ statusCode: 403 }),
  );
};
describe('unmounted publication access policy', () => {
  it('requires distributor admins to use their verified own scope, ignoring a spoofed header and token did', () => {
    expect(authorizePublicationScope({ ...token, did: other }, da, other, own)).toBe(own);
    denies(token, da, other, other);
    denies(token, { ...da, distributorId: null }, undefined, own);
  });
  it('requires platform admins to select the target scope explicitly', () => {
    expect(authorizePublicationScope(token, sa, other.toUpperCase(), other)).toBe(other);
    denies(token, sa, undefined, other);
    denies(token, sa, own, other);
    denies(token, sa, ['bad', own], own);
    denies(token, sa, 'invalid', other);
  });
  it('does not grant publication from draft editing or unrelated permissions', () => {
    for (const permissions of [
      [],
      ['stock.manage'],
      ['products.manage'],
      ['products.manage', 'stock.manage'],
    ])
      denies(token, { ...da, permissions }, undefined, own);
    denies(token, { ...sa, permissions: ['products.manage'] }, own, own);
  });
  it('rejects invalid session state, subjects, roles, and targets', () => {
    for (const session of [
      { ...da, revokedAt: '2025-01-01' },
      { ...da, accountStatus: 'inactive' as const },
      { ...da, mustChangePassword: true },
      { ...da, staffRole: null },
      { ...da, sessionVersion: 5 },
      { ...da, sid: 'sid-2' },
      { ...da, accountId: 'other' },
      { ...da, typ: 'driver' as const },
    ])
      denies(token, session, undefined, own);
    denies({ ...token, typ: 'shopkeeper' }, da, undefined, own);
    denies({ ...token, sub: '' }, { ...da, accountId: '' }, undefined, own);
    denies({ ...token, sid: '' }, { ...da, sid: '' }, undefined, own);
    denies(token, da, undefined, 'not-a-uuid');
  });
});
