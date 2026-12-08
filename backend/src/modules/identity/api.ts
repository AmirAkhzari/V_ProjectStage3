import type pg from 'pg';
import type { Redis } from 'ioredis';
import type { SessionAuthority } from '../../platform/auth/sessionAuthority.js';
import { deactivateAccount } from './application/deactivateAccount.js';
import {
  createIdentityDriver,
  getIdentityDriver,
  listIdentityDrivers,
  parseDriverName,
  parseVehicleInput,
  updateIdentityDriver,
  type CreateDriverInput,
  type IdentityDriverRecord,
  type IdentityDriverRuntime,
  type UpdateDriverInput,
} from './application/adminDrivers.js';
import { assertIssuanceAllowed } from './application/loginGate.js';
import { revokeSubjectSessions } from './application/revokeSessions.js';
import type { SessionRevokeReason } from './events.js';
import type { DrainLog } from './infra/session/pgSessionStore.js';
import type { TenantContext } from '../../platform/db/tenant.js';

export type { IdentityDriverRecord, IdentityDriverRuntime, CreateDriverInput, UpdateDriverInput };
export { parseDriverName, parseVehicleInput };

export interface IdentityDriverApi {
  listDrivers(
    tenant: TenantContext,
    opts: { active?: boolean | null; distributorId?: string | null },
  ): Promise<IdentityDriverRecord[]>;
  getDriver(tenant: TenantContext, driverId: string): Promise<IdentityDriverRecord | null>;
  createDriver(tenant: TenantContext, input: CreateDriverInput): Promise<IdentityDriverRecord>;
  updateDriver(tenant: TenantContext, input: UpdateDriverInput): Promise<IdentityDriverRecord>;
}

export function createIdentityDriverApi(runtime: IdentityDriverRuntime): IdentityDriverApi {
  return {
    listDrivers: (tenant, opts) => listIdentityDrivers(runtime.identityPool, tenant, opts),
    getDriver: (tenant, driverId) => getIdentityDriver(runtime.identityPool, tenant, driverId),
    createDriver: (tenant, input) => createIdentityDriver(runtime, tenant, input),
    updateDriver: (tenant, input) => updateIdentityDriver(runtime, tenant, input),
  };
}

/**
 * Public synchronous API of the `identity` module (§9.3 rules 1 and 5).
 */
export interface IdentityApi {
  revokeSubjectSessions(input: {
    accountId: string;
    reason: SessionRevokeReason;
  }): Promise<{ sids: string[] }>;
  deactivateAccount(accountId: string): Promise<{ sids: string[] }>;
  assertIssuanceAllowed(
    accountId: string | null,
  ): Promise<{ status: 'ok' } | { status: 'rejected'; reason: 'invalid_credentials' }>;
}

export function createIdentityApi(
  pool: pg.Pool,
  authority: SessionAuthority,
  redis: Redis,
  log: DrainLog,
): IdentityApi {
  return {
    revokeSubjectSessions: (input) => revokeSubjectSessions(pool, authority, input, log),
    deactivateAccount: (accountId) => deactivateAccount(pool, authority, accountId, log),
    assertIssuanceAllowed: (accountId) => assertIssuanceAllowed(redis, pool, accountId),
  };
}
