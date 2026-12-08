import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';
import {
  createIdentityDriverApi,
  parseDriverName,
  parseVehicleInput,
  type IdentityDriverRecord,
  type IdentityDriverRuntime,
} from '../../identity/api.js';

export interface DriverTodayStats {
  total: number;
  remaining: number;
  awaiting: number;
  confirmed: number;
}

export interface AdminDriverListItem extends IdentityDriverRecord {
  distributorName: string;
  today: DriverTodayStats;
}

export interface AdminDriversPools {
  appDb: pg.Pool;
  identity: IdentityDriverRuntime;
}

export interface AdminDriverListQuery {
  active: boolean | null;
  distributorId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const validationFailed = () =>
  new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
const forbidden = () => new AppError('FORBIDDEN', 403, 'Forbidden');
const notFound = () => new AppError('NOT_FOUND', 404, 'Resource not found');

const emptyToday = (): DriverTodayStats => ({
  total: 0,
  remaining: 0,
  awaiting: 0,
  confirmed: 0,
});

export function readAdminDriversQuery(query: unknown): AdminDriverListQuery {
  const source =
    typeof query === 'object' && query !== null ? (query as Record<string, unknown>) : {};
  const rawActive = source['active'];
  let active: boolean | null = null;
  if (rawActive !== undefined) {
    if (rawActive === 'true') active = true;
    else if (rawActive === 'false') active = false;
    else throw validationFailed();
  }
  const rawDist = source['distributorId'];
  let distributorId: string | null = null;
  if (rawDist !== undefined && rawDist !== '') {
    if (typeof rawDist !== 'string' || !UUID.test(rawDist)) throw validationFailed();
    distributorId = rawDist.toLowerCase();
  }
  return { active, distributorId };
}

export interface ParsedCreateDriverBody {
  distributorId?: string;
  username: string;
  name: string;
  phone: string;
  vehicle: { type: string; plate: string } | null;
  active: boolean;
  password: string;
}

const CREATE_DRIVER_KEYS = new Set([
  'id',
  'distributorId',
  'username',
  'name',
  'phone',
  'vehicle',
  'active',
  'password',
]);

export function parseCreateDriverBody(body: unknown): ParsedCreateDriverBody {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw validationFailed();
  const record = body as Record<string, unknown>;
  if (Object.keys(record).some((k) => !CREATE_DRIVER_KEYS.has(k))) throw validationFailed();
  if (record['id'] !== undefined) throw validationFailed();

  let distributorId: string | undefined;
  if (record['distributorId'] !== undefined && record['distributorId'] !== null) {
    if (typeof record['distributorId'] !== 'string' || !UUID.test(record['distributorId'])) {
      throw validationFailed();
    }
    distributorId = record['distributorId'].toLowerCase();
  }

  if (typeof record['username'] !== 'string') throw validationFailed();
  const name = parseDriverName(record['name']);
  if (typeof record['phone'] !== 'string') throw validationFailed();
  const vehicle = parseVehicleInput(record['vehicle']);
  const active = record['active'] === undefined ? true : record['active'];
  if (typeof active !== 'boolean') throw validationFailed();
  if (typeof record['password'] !== 'string' || record['password'].length === 0) {
    throw validationFailed();
  }

  return {
    ...(distributorId ? { distributorId } : {}),
    username: record['username'],
    name,
    phone: record['phone'],
    vehicle,
    active,
    password: record['password'],
  };
}

export interface ParsedPatchDriverBody {
  id?: string;
  distributorId?: string;
  username?: string;
  name?: string;
  phone?: string;
  vehicle?: { type: string; plate: string } | null;
  active?: boolean;
}

const PATCH_DRIVER_KEYS = new Set([
  'id',
  'distributorId',
  'username',
  'name',
  'phone',
  'vehicle',
  'active',
  'password',
]);

export function parsePatchDriverBody(body: unknown, pathId: string): ParsedPatchDriverBody {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw validationFailed();
  const record = body as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0 || keys.some((k) => !PATCH_DRIVER_KEYS.has(k))) throw validationFailed();

  let id: string | undefined;
  if (record['id'] !== undefined) {
    if (typeof record['id'] !== 'string' || record['id'].toLowerCase() !== pathId.toLowerCase()) {
      throw validationFailed();
    }
    id = record['id'].toLowerCase();
  }

  let distributorId: string | undefined;
  if (record['distributorId'] !== undefined) {
    if (typeof record['distributorId'] !== 'string' || !UUID.test(record['distributorId'])) {
      throw validationFailed();
    }
    distributorId = record['distributorId'].toLowerCase();
  }

  let username: string | undefined;
  if (record['username'] !== undefined) {
    if (typeof record['username'] !== 'string') throw validationFailed();
    username = record['username'];
  }

  const name = record['name'] !== undefined ? parseDriverName(record['name']) : undefined;

  let phone: string | undefined;
  if (record['phone'] !== undefined) {
    if (typeof record['phone'] !== 'string') throw validationFailed();
    phone = record['phone'];
  }

  const vehicle =
    record['vehicle'] !== undefined ? parseVehicleInput(record['vehicle']) : undefined;

  let active: boolean | undefined;
  if (record['active'] !== undefined) {
    if (typeof record['active'] !== 'boolean') throw validationFailed();
    active = record['active'];
  }

  if (
    username === undefined &&
    name === undefined &&
    phone === undefined &&
    vehicle === undefined &&
    active === undefined
  ) {
    throw validationFailed();
  }

  return {
    ...(id ? { id } : {}),
    ...(distributorId ? { distributorId } : {}),
    ...(username !== undefined ? { username } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(phone !== undefined ? { phone } : {}),
    ...(vehicle !== undefined ? { vehicle } : {}),
    ...(active !== undefined ? { active } : {}),
  };
}

async function loadDistributorNamesAndTodayStats(
  appDb: pg.Pool,
  tenant: TenantContext,
  drivers: readonly IdentityDriverRecord[],
): Promise<{
  distributorNames: Map<string, string>;
  todayByDriver: Map<string, DriverTodayStats>;
}> {
  if (drivers.length === 0) {
    return { distributorNames: new Map(), todayByDriver: new Map() };
  }
  const distributorIds = [...new Set(drivers.map((d) => d.distributorId))];
  const driverIds = drivers.map((d) => d.id);

  return withTenant(appDb, tenant, async ({ client }) => {
    const dists = await client.query<{ id: string; name: string }>(
      'SELECT id, name FROM tenancy.distributors WHERE id = ANY($1::uuid[])',
      [distributorIds],
    );
    const stats = await client.query<{
      driver_id: string;
      total: number;
      remaining: number;
      awaiting: number;
      confirmed: number;
    }>(
      `SELECT d.driver_id,
              count(*)::int AS total,
              count(*) FILTER (WHERE d.status IN ('assigned', 'rejected'))::int AS remaining,
              count(*) FILTER (WHERE d.status = 'awaiting_confirmation')::int AS awaiting,
              count(*) FILTER (WHERE d.status = 'confirmed')::int AS confirmed
         FROM delivery.assignments d
         JOIN ordering.orders o ON o.id = d.order_id
        WHERE d.driver_id = ANY($1::uuid[])
          AND o.delivery_date = CURRENT_DATE
          AND d.status <> 'cancelled'
        GROUP BY d.driver_id`,
      [driverIds],
    );

    const distributorNames = new Map(dists.rows.map((r) => [r.id, r.name]));
    const todayByDriver = new Map(
      stats.rows.map((r) => [
        r.driver_id,
        {
          total: r.total,
          remaining: r.remaining,
          awaiting: r.awaiting,
          confirmed: r.confirmed,
        },
      ]),
    );
    return { distributorNames, todayByDriver };
  });
}

export async function listAdminDrivers(
  pools: AdminDriversPools,
  tenant: TenantContext,
  query: AdminDriverListQuery,
): Promise<AdminDriverListItem[]> {
  const api = createIdentityDriverApi(pools.identity);
  const drivers = await api.listDrivers(tenant, query);
  const { distributorNames, todayByDriver } = await loadDistributorNamesAndTodayStats(
    pools.appDb,
    tenant,
    drivers,
  );
  return drivers.map((driver) => ({
    ...driver,
    distributorName: distributorNames.get(driver.distributorId) ?? '',
    today: todayByDriver.get(driver.id) ?? emptyToday(),
  }));
}

export async function getAdminDriver(
  pools: AdminDriversPools,
  tenant: TenantContext,
  driverId: string,
): Promise<AdminDriverListItem | null> {
  if (!UUID.test(driverId)) return null;
  const api = createIdentityDriverApi(pools.identity);
  const driver = await api.getDriver(tenant, driverId);
  if (!driver) return null;
  const { distributorNames, todayByDriver } = await loadDistributorNamesAndTodayStats(
    pools.appDb,
    tenant,
    [driver],
  );
  return {
    ...driver,
    distributorName: distributorNames.get(driver.distributorId) ?? '',
    today: todayByDriver.get(driver.id) ?? emptyToday(),
  };
}

export async function createAdminDriver(
  pools: AdminDriversPools,
  tenant: TenantContext,
  body: ParsedCreateDriverBody,
  actor: { staffId: string; staffRole: string; ip: string | null },
): Promise<IdentityDriverRecord> {
  let targetDistributorId: string | undefined;
  if (tenant.distributorId) {
    if (body.distributorId && body.distributorId !== tenant.distributorId.toLowerCase()) {
      throw forbidden();
    }
    targetDistributorId = tenant.distributorId.toLowerCase();
  } else if (tenant.isPlatform) {
    targetDistributorId = body.distributorId;
  }
  if (!targetDistributorId) throw validationFailed();

  const distRes = await withTenant(pools.appDb, tenant, ({ client }) =>
    client.query<{ id: string; name: string }>(
      'SELECT id, name FROM tenancy.distributors WHERE id = $1',
      [targetDistributorId],
    ),
  );
  const dist = distRes.rows[0];
  if (!dist) throw notFound();

  const api = createIdentityDriverApi(pools.identity);
  return api.createDriver(tenant, {
    distributorId: dist.id,
    distributorName: dist.name,
    username: body.username,
    name: body.name,
    phone: body.phone,
    vehicle: body.vehicle,
    active: body.active,
    password: body.password,
    staffId: actor.staffId,
    staffRole: actor.staffRole,
    ip: actor.ip,
  });
}

export async function updateAdminDriver(
  pools: AdminDriversPools,
  tenant: TenantContext,
  driverId: string,
  body: ParsedPatchDriverBody,
  actor: { staffId: string; staffRole: string; ip: string | null },
): Promise<IdentityDriverRecord> {
  if (!UUID.test(driverId)) throw notFound();
  const api = createIdentityDriverApi(pools.identity);
  const existing = await api.getDriver(tenant, driverId);
  if (!existing) throw notFound();
  if (body.distributorId && body.distributorId !== existing.distributorId.toLowerCase()) {
    throw validationFailed();
  }

  let distributorName: string | undefined;
  if (body.username !== undefined) {
    const distRes = await withTenant(pools.appDb, tenant, ({ client }) =>
      client.query<{ name: string }>('SELECT name FROM tenancy.distributors WHERE id = $1', [
        existing.distributorId,
      ]),
    );
    distributorName = distRes.rows[0]?.name;
  }

  return api.updateDriver(tenant, {
    driverId,
    ...(distributorName ? { distributorName } : {}),
    ...(body.username !== undefined ? { username: body.username } : {}),
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(body.phone !== undefined ? { phone: body.phone } : {}),
    ...(body.vehicle !== undefined ? { vehicle: body.vehicle } : {}),
    ...(body.active !== undefined ? { active: body.active } : {}),
    staffId: actor.staffId,
    staffRole: actor.staffRole,
    ip: actor.ip,
  });
}
