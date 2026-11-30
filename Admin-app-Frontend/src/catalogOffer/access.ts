import type { AdminSession } from "@/types";
import { ApiClientError, notFoundError, validationError } from "@/lib/adminError";

export function assertSignedIn(session: AdminSession | null): AdminSession {
  if (!session) throw new ApiClientError("برای ادامه باید دوباره وارد شوید.", "UNAUTHENTICATED", 401);
  return session;
}

export function productOwner(product: { ownerDistributorId?: string | null }) {
  return product.ownerDistributorId ?? null;
}

/** List and detail. Another tenant's product is invisible, same as missing. */
export function canSeeProduct(session: AdminSession, product: { ownerDistributorId?: string | null }) {
  if (session.staff.role === "super_admin") return session.permissions.includes("products.manage");
  if (session.staff.role !== "distributor_admin" || !session.permissions.includes("stock.manage")) return false;
  const owner = productOwner(product);
  return owner === null || owner === session.staff.distributorId;
}

/** Product fields, or only the caller's offer when the master is global. */
export function editScope(
  session: AdminSession,
  product: { ownerDistributorId?: string | null },
): "product" | "offer" | "none" {
  if (!canSeeProduct(session, product)) return "none";
  const owner = productOwner(product);
  if (session.staff.role === "super_admin") return "product";
  if (owner && owner === session.staff.distributorId) return "product";
  if (owner === null) return "offer";
  return "none";
}

/**
 * Owner is the session tenant for a distributor admin, and null for a super admin.
 * A body value is never read.
 */
export function createOwner(session: AdminSession) {
  if (session.staff.role === "super_admin" && session.permissions.includes("products.manage")) return null;
  if (session.staff.role === "distributor_admin" && session.permissions.includes("stock.manage")) {
    if (!session.staff.distributorId) throw notFoundError();
    return session.staff.distributorId;
  }
  throw notFoundError();
}

export function assertIdempotencyKey(key: string | undefined) {
  if (!key || key.length < 16 || key.length > 128) throw validationError();
  return key;
}
