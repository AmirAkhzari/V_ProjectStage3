import type pg from 'pg';
import { expect } from 'vitest';

export interface RecordedSetConfig {
  name: string;
  value: string;
}

export interface RecordingPool extends pg.Pool {
  readonly setConfigs: RecordedSetConfig[];
  readonly preCommitDistGucs: Array<string | null>;
  resetRecords(): void;
}

/**
 * Test-only pg.Pool proxy (N-51-1): records every `set_config` on checked-out clients and reads
 * `current_setting('app.distributor_id', true)` right before COMMIT inside the transaction.
 */
export function createRecordingPool(inner: pg.Pool): RecordingPool {
  const setConfigs: RecordedSetConfig[] = [];
  const preCommitDistGucs: Array<string | null> = [];

  const wrapClient = (client: pg.PoolClient): pg.PoolClient =>
    new Proxy(client, {
      get(target, prop) {
        if (prop === 'query') {
          return async (...args: unknown[]) => {
            const sql =
              typeof args[0] === 'string'
                ? args[0]
                : ((args[0] as { text?: string } | undefined)?.text ?? '');
            const params = Array.isArray(args[1])
              ? args[1]
              : (args[0] as { values?: unknown[] } | undefined)?.values;
            if (/\bset_config\s*\(/i.test(sql)) {
              if (Array.isArray(params) && typeof params[0] === 'string') {
                setConfigs.push({ name: params[0], value: String(params[1] ?? '') });
              } else {
                const match = /set_config\(\s*'([^']+)'\s*,\s*([^,)]+)/i.exec(sql);
                if (match) setConfigs.push({ name: match[1]!, value: match[2]!.trim() });
              }
            }
            if (sql.trim().toUpperCase() === 'COMMIT') {
              const guc = await target.query<{ d: string | null }>(
                "SELECT current_setting('app.distributor_id', true) AS d",
              );
              preCommitDistGucs.push(guc.rows[0]?.d ?? null);
            }
            return Reflect.apply(target.query, target, args);
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

  return new Proxy(inner, {
    get(target, prop) {
      if (prop === 'setConfigs') return setConfigs;
      if (prop === 'preCommitDistGucs') return preCommitDistGucs;
      if (prop === 'resetRecords') {
        return () => {
          setConfigs.length = 0;
          preCommitDistGucs.length = 0;
        };
      }
      if (prop === 'connect') {
        return async (...args: unknown[]) => {
          const client = await (Reflect.apply(
            target.connect,
            target,
            args,
          ) as Promise<pg.PoolClient>);
          return wrapClient(client);
        };
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  }) as RecordingPool;
}

export function assertShopkeeperGucsClean(pool: RecordingPool): void {
  expect(pool.setConfigs.some((c) => c.name === 'app.shopkeeper_id')).toBe(true);
  expect(pool.setConfigs.some((c) => c.name === 'app.distributor_id')).toBe(false);
  expect(pool.preCommitDistGucs.length).toBeGreaterThan(0);
  for (const val of pool.preCommitDistGucs) {
    expect(val === null || val === '').toBe(true);
  }
}
