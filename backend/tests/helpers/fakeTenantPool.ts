import type pg from 'pg';

export interface RecordedQuery {
  sql: string;
  params?: readonly unknown[] | undefined;
}

export interface FakeResult {
  rows: Record<string, unknown>[];
  rowCount?: number | null;
}

export interface FakeTenantPool {
  pool: pg.Pool;
  queries: RecordedQuery[];
}

/**
 * A `withTenant`-compatible pool: BEGIN/set_config/COMMIT are recorded and the statement is
 * answered by `answer`. No real connection is opened.
 */
export function fakeTenantPool(
  answer: (sql: string, params?: readonly unknown[]) => FakeResult,
): FakeTenantPool {
  const queries: RecordedQuery[] = [];
  const query = (sql: string, params?: readonly unknown[]) => {
    queries.push({ sql, params });
    const result = answer(sql, params);
    return Promise.resolve({
      rows: result.rows,
      rowCount: result.rowCount ?? result.rows.length,
    });
  };
  const client = { query, release: () => undefined };
  return { pool: { connect: () => Promise.resolve(client) } as unknown as pg.Pool, queries };
}

/** The value `withTenant` set for a GUC, if the statement ran. */
export function gucValue(queries: readonly RecordedQuery[], name: string): unknown {
  return queries.find((query) => query.sql.includes('set_config') && query.params?.[0] === name)
    ?.params?.[1];
}
