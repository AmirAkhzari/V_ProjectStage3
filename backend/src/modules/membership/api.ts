import type pg from 'pg';
import type { TenantContext } from '../../platform/db/tenant.js';
import { getEntitlement, type ShopkeeperEntitlement } from './application/getSubscription.js';
import { PRO_MONTHLY_PRICE_TOMAN } from './domain/plan.js';

export type { ShopkeeperEntitlement };

/**
 * Public synchronous API of the `membership` module (§9.3 rules 1 and 5). Together with `events.ts` this
 * is the only file other modules may import.
 *
 * The price is exposed here (not imported from `domain/plan.ts` by other modules) so the number the shop
 * is charged has exactly one owner. Period activation is not part of the API while the payment surface
 * is PENDING (FIX-PR1); it returns with payments re-entry.
 */
export interface MembershipApi {
  readonly monthlyPrice: number;
  getEntitlement(pool: pg.Pool, tenant: TenantContext): Promise<ShopkeeperEntitlement | null>;
}

export function createMembershipApi(): MembershipApi {
  return {
    monthlyPrice: PRO_MONTHLY_PRICE_TOMAN,
    getEntitlement,
  };
}
