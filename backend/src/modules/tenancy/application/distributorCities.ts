import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = () => new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
const notFound = () => new AppError('NOT_FOUND', 404, 'Resource not found');
function validateIds(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 500) throw invalid();
  const ids: string[] = [];
  for (const value of input) {
    if (typeof value !== 'string' || !UUID.test(value)) throw invalid();
    ids.push(value.toLowerCase());
  }
  if (new Set(ids).size !== ids.length) throw invalid();
  return ids.sort();
}
export function parseCityIds(body: unknown): { cityIds: string[]; expectedCityIds?: string[] } {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid();
  const source = body as Record<string, unknown>;
  if (Object.keys(source).some((key) => key !== 'cityIds' && key !== 'expectedCityIds'))
    throw invalid();
  const cityIds = validateIds(source['cityIds']);
  return {
    cityIds,
    ...(source['expectedCityIds'] === undefined
      ? {}
      : { expectedCityIds: validateIds(source['expectedCityIds']) }),
  };
}
function requireScope(tenant: TenantContext, id: string) {
  if (
    tenant.subjectType !== 'staff' ||
    (!tenant.isPlatform && tenant.distributorId?.toLowerCase() !== id.toLowerCase())
  )
    throw notFound();
}
export async function replaceDistributorCities(
  pool: pg.Pool,
  tenant: TenantContext,
  id: string,
  input: { cityIds: string[]; expectedCityIds?: string[] },
  actor: { id: string; role: string; ip: string },
) {
  const { cityIds, expectedCityIds } = input;
  if (!UUID.test(id)) throw notFound();
  requireScope(tenant, id);
  return withTenant(pool, tenant, async ({ client }) => {
    // Serializes competing replacements, including the empty-to-nonempty case.
    const distributor = await client.query(
      'SELECT id FROM tenancy.distributors WHERE id = $1 FOR UPDATE',
      [id],
    );
    if (!distributor.rowCount) throw notFound();
    const cities = await client.query<{ id: string }>(
      'SELECT id::text FROM tenancy.cities WHERE id = ANY($1::uuid[]) ORDER BY id',
      [cityIds],
    );
    if (cities.rows.length !== cityIds.length) throw notFound();
    const previous = await client.query<{ id: string }>(
      'SELECT city_id::text AS id FROM tenancy.distributor_cities WHERE distributor_id = $1 ORDER BY city_id',
      [id],
    );
    const before = previous.rows.map((r) => r.id);
    if (expectedCityIds && JSON.stringify(before) !== JSON.stringify(expectedCityIds))
      throw new AppError('VALIDATION_FAILED', 409, 'Service cities changed; reload before saving');
    if (JSON.stringify(before) !== JSON.stringify(cityIds)) {
      await client.query('DELETE FROM tenancy.distributor_cities WHERE distributor_id = $1', [id]);
      if (cityIds.length)
        await client.query(
          'INSERT INTO tenancy.distributor_cities (distributor_id, city_id) SELECT $1::uuid, unnest($2::uuid[])',
          [id, cityIds],
        );
      await client.query(
        `INSERT INTO platform.audit_log (id, at, actor_type, actor_id, actor_name, distributor_id, action, entity, entity_id, data, ip)
        VALUES ($1, now(), 'staff', $2, $3, $4::uuid, 'distributor_cities_updated', 'distributor', $4::uuid::text, $5, $6)`,
        [
          randomUUID(),
          actor.id,
          actor.role,
          id,
          JSON.stringify({ before, after: cityIds }),
          actor.ip,
        ],
      );
    }
    return { distributorId: id.toLowerCase(), cityIds };
  });
}
export async function getDistributorCities(pool: pg.Pool, tenant: TenantContext, id: string) {
  requireScope(tenant, id);
  return withTenant(
    pool,
    tenant,
    async ({ client }) =>
      (
        await client.query<{ id: string; name: string }>(
          `SELECT c.id::text, c.name FROM tenancy.distributor_cities dc JOIN tenancy.cities c ON c.id = dc.city_id WHERE dc.distributor_id = $1 ORDER BY c.id`,
          [id],
        )
      ).rows,
  );
}
