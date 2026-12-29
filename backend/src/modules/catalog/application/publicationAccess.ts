import type { AccessClaims } from '../../../platform/auth/jwt.js';
import type { SessionSnapshot } from '../../../platform/auth/sessionAuthority.js';
import { principalToTenant } from '../../../platform/auth/tenantPrincipal.js';
import { AppError } from '../../../platform/http/errors.js';

/** Proposed dedicated capability; it is not yet registered or granted by the frozen permission contract. */
export const PUBLICATION_PERMISSION = 'catalog.publish';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Unmounted access policy. Claims must come from a verified staff token, and the
 * snapshot must come from a fresh, authoritative session check. This function
 * does not verify tokens or session freshness, grant DB access, or publish.
 * Never construct either argument from an HTTP request body.
 */
export function authorizePublicationScope(
  claims: AccessClaims,
  snapshot: SessionSnapshot,
  scopeHeader: string | string[] | undefined,
  requestedDistributorId: string,
): string {
  const forbidden = () => new AppError('FORBIDDEN', 403, 'Forbidden');
  if (
    claims.typ !== 'staff' ||
    snapshot.typ !== 'staff' ||
    claims.sub.length === 0 ||
    claims.sid.length === 0 ||
    claims.sub !== snapshot.accountId ||
    claims.sid !== snapshot.sid ||
    claims.sv !== snapshot.sessionVersion ||
    snapshot.accountStatus !== 'active' ||
    snapshot.revokedAt !== null ||
    snapshot.mustChangePassword ||
    (snapshot.staffRole !== 'super_admin' && snapshot.staffRole !== 'distributor_admin') ||
    !snapshot.permissions.includes(PUBLICATION_PERMISSION) ||
    !UUID.test(requestedDistributorId)
  )
    throw forbidden();
  let scopedId: string | undefined;
  try {
    scopedId = principalToTenant(claims, snapshot, scopeHeader).tenant.distributorId;
  } catch {
    throw forbidden();
  }
  if (
    !scopedId ||
    !UUID.test(scopedId) ||
    scopedId.toLowerCase() !== requestedDistributorId.toLowerCase()
  )
    throw forbidden();
  return scopedId.toLowerCase();
}
