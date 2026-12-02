import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';

/**
 * C4 response, aligned with `DriverProfile` in the driver frontend. `name`,
 * `distributorPhone` and `vehicle` have no backing column yet (no driver name, no distributor
 * phone, no vehicles table) and are documented nulls until a schema slice adds them.
 */
export interface DriverProfileView {
  id: string;
  username: string;
  name: null;
  phone: string | null;
  distributorId: string;
  distributorName: string | null;
  distributorPhone: null;
  vehicle: null;
}

interface DriverRow {
  id: string;
  username: string;
  phone: string | null;
  distributor_id: string;
}

interface DriverProfilePools {
  /** `vproject_identity`: the only role that can read `identity.accounts`/`driver_credentials`. */
  identityPool: pg.Pool;
  /** `vproject_app`: reads `tenancy.distributors` through the RLS policy. */
  appDb?: pg.Pool;
}

/**
 * C4: identity and tenant come from the session principal only. Both reads run inside
 * `withTenant`, so `driver_credentials` is scoped by `app.distributor_id` (a stale session
 * cannot read another tenant's credentials) and the distributor name by the same GUC.
 * A missing account/credential row is indistinguishable from absent (404 at the HTTP layer).
 */
export async function getDriverProfile(
  pools: DriverProfilePools,
  tenant: TenantContext,
): Promise<DriverProfileView | null> {
  if (!tenant.driverId || !tenant.distributorId) return null;
  const found = await withTenant(pools.identityPool, tenant, ({ client }) =>
    client.query<DriverRow>(
      `SELECT a.id, a.username_norm AS username, a.phone, c.distributor_id
         FROM identity.accounts a
         JOIN identity.driver_credentials c ON c.account_id = a.id
        WHERE a.id = $1 AND a.typ = 'driver' AND a.status = 'active'`,
      [tenant.driverId],
    ),
  );
  const row = found.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    name: null,
    phone: row.phone,
    distributorId: row.distributor_id,
    // The visible row is the session's own tenant; a deleted or foreign row stays null.
    distributorName: await readDistributorName(pools.appDb, tenant),
    distributorPhone: null,
    vehicle: null,
  };
}

async function readDistributorName(
  appDb: pg.Pool | undefined,
  tenant: TenantContext,
): Promise<string | null> {
  if (!appDb) return null;
  const found = await withTenant(appDb, tenant, ({ client }) =>
    client.query<{ name: string }>('SELECT name FROM tenancy.distributors WHERE id = $1', [
      tenant.distributorId,
    ]),
  );
  return found.rows[0]?.name ?? null;
}
