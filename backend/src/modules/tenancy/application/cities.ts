import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';

const invalid = () => new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function parseCity(body: unknown): string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw invalid();
  const obj = body as Record<string, unknown>;
  if (Object.keys(obj).length !== 1 || typeof obj['name'] !== 'string') throw invalid();
  const name = obj['name'].trim();
  if (!name || Array.from(name).length > 200 || /\p{Cc}/u.test(name)) throw invalid();
  return name;
}
export function parseCityPage(query: unknown): { limit: number; after: string | null } {
  if (typeof query !== 'object' || query === null || Array.isArray(query)) throw invalid();
  const obj = query as Record<string, unknown>;
  if (Object.keys(obj).some((k) => k !== 'limit' && k !== 'after')) throw invalid();
  const limit = obj['limit'] === undefined ? 500 : Number(obj['limit']);
  if (
    obj['limit'] !== undefined &&
    (typeof obj['limit'] !== 'string' ||
      !/^[1-9][0-9]*$/.test(obj['limit']) ||
      !Number.isSafeInteger(limit) ||
      limit > 500)
  )
    throw invalid();
  if (obj['after'] !== undefined && (typeof obj['after'] !== 'string' || !UUID.test(obj['after'])))
    throw invalid();
  return { limit, after: (obj['after'] as string | undefined)?.toLowerCase() ?? null };
}
function platformOnly(tenant: TenantContext) {
  if (tenant.subjectType !== 'staff' || !tenant.isPlatform)
    throw new AppError('FORBIDDEN', 403, 'Platform scope required');
}
export async function listCities(
  pool: pg.Pool,
  tenant: TenantContext,
  page: { limit: number; after: string | null },
) {
  platformOnly(tenant);
  const rows = await withTenant(
    pool,
    tenant,
    async ({ client }) =>
      (
        await client.query<{ id: string; name: string }>(
          'SELECT id::text, name FROM tenancy.cities WHERE ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2',
          [page.after, page.limit + 1],
        )
      ).rows,
  );
  const hasMore = rows.length > page.limit;
  const items = rows.slice(0, page.limit);
  return { items, hasMore, nextAfter: hasMore ? items[items.length - 1]!.id : null };
}
export async function createCity(
  pool: pg.Pool,
  tenant: TenantContext,
  name: string,
  actor: { id: string; role: string; ip: string },
) {
  platformOnly(tenant);
  return withTenant(pool, tenant, async ({ client }) => {
    const result = await client.query<{ id: string; name: string }>(
      'INSERT INTO tenancy.cities (name) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id::text, name',
      [name],
    );
    const city = result.rows[0];
    if (!city) throw new AppError('VALIDATION_FAILED', 409, 'City already exists');
    await client.query(
      `INSERT INTO platform.audit_log (id, at, actor_type, actor_id, actor_name, action, entity, entity_id, data, ip)
      VALUES ($1, now(), 'staff', $2, $3, 'city_created', 'city', $4, $5, $6)`,
      [randomUUID(), actor.id, actor.role, city.id, JSON.stringify({ name: city.name }), actor.ip],
    );
    return city;
  });
}
