import type pg from 'pg';
import { withTenant, type TenantContext } from '../../../platform/db/tenant.js';
import { AppError } from '../../../platform/http/errors.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_PAGE = 500;
const invalid = () => new AppError('VALIDATION_FAILED', 400, 'Request could not be processed');

export function readCategoryPage(query: unknown): { limit: number; after: string | null } {
  if (typeof query !== 'object' || query === null || Array.isArray(query)) throw invalid();
  const source = query as Record<string, unknown>;
  if (Object.keys(source).some((key) => key !== 'limit' && key !== 'after')) throw invalid();
  const limit = source['limit'] === undefined ? MAX_PAGE : Number(source['limit']);
  if (
    source['limit'] !== undefined &&
    (typeof source['limit'] !== 'string' ||
      !/^[1-9][0-9]*$/.test(source['limit']) ||
      !Number.isSafeInteger(limit) ||
      limit > MAX_PAGE)
  )
    throw invalid();
  const after = source['after'];
  if (after !== undefined && (typeof after !== 'string' || !UUID.test(after))) throw invalid();
  return { limit, after: (after as string | undefined)?.toLowerCase() ?? null };
}

export interface AdminCategory {
  id: string;
  name: string;
  slug: string | null;
  parentId: string | null;
  sort: number;
}

/** Stable UUID-keyset pagination; it does not depend on editable category names or sort. */
export async function listAdminCategories(
  pool: pg.Pool,
  tenant: TenantContext,
  page: { limit: number; after: string | null },
): Promise<{ items: AdminCategory[]; hasMore: boolean; nextAfter: string | null }> {
  const rows = await withTenant(pool, tenant, async ({ client }) => {
    const result = await client.query<{
      id: string;
      name: string;
      slug: string | null;
      parent_id: string | null;
      sort: number;
    }>(
      `SELECT id::text, name, slug, parent_id::text, sort FROM catalog.categories
       WHERE ($1::uuid IS NULL OR id > $1::uuid) ORDER BY id LIMIT $2`,
      [page.after, page.limit + 1],
    );
    return result.rows;
  });
  const hasMore = rows.length > page.limit;
  const items = rows.slice(0, page.limit).map((row) => ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    parentId: row.parent_id,
    sort: row.sort,
  }));
  return { items, hasMore, nextAfter: hasMore ? items[items.length - 1]!.id : null };
}
