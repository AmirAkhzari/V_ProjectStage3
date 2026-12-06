export const GOLDEN_PATH: string;

export interface SecuritySnapshot {
  policies: string[];
  tableGrants: string[];
  columnGrants: string[];
  triggers: string[];
  guardFunction: string[];
  rls: string[];
}

/** Queries the catalog on an open pg client (run inside a READ ONLY transaction). */
export function collectSnapshot(client: {
  query: (sql: string) => Promise<{ rows: Record<string, unknown>[] }>;
}): Promise<SecuritySnapshot>;

/** Strict section-by-section comparison. An empty array means no drift. */
export function diffSnapshot(golden: SecuritySnapshot, live: SecuritySnapshot): string[];
