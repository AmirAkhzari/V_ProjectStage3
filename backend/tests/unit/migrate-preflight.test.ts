import { describe, expect, it } from 'vitest';
import {
  assertMissingRolesPreflight,
  isMissingRolesBypass,
  MISSING_ROLES_GUC,
  type SettingReader,
} from '../../src/platform/db/migrate.js';

/** Returns whatever the server would report for the bypass GUC; null means unset. */
const reader = (setting: string | null): SettingReader => ({
  query: (sql: string) => {
    expect(sql).toContain(MISSING_ROLES_GUC);
    expect(sql).toContain('current_setting');
    return Promise.resolve({ rows: [{ setting }] });
  },
});

const LOCAL = 'postgresql://vproject_migrator@127.0.0.1:5432/db';
const HOSTED = 'postgresql://vproject_migrator@ep-x.eu-central-1.aws.neon.tech/db?sslmode=require';

const rejected = async (setting: string | null, url: string, nodeEnv: string): Promise<string> => {
  try {
    await assertMissingRolesPreflight(reader(setting), url, nodeEnv);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the preflight to refuse, but it passed');
};

describe('MR-1 migrate preflight', () => {
  it("refuses 'on' when NODE_ENV=production, even on loopback", async () => {
    expect(await rejected('on', LOCAL, 'production')).toMatch(/must not be set/);
  });

  it('refuses a merely present flag in production, including an explicit off', async () => {
    expect(await rejected('off', LOCAL, 'production')).toMatch(/must not be set/);
  });

  it('refuses a persisted flag on a hosted target outside production', async () => {
    expect(await rejected('on', HOSTED, 'test')).toMatch(/must not be set/);
    expect(await rejected('off', HOSTED, 'test')).toMatch(/must not be set/);
  });

  it('allows an unset flag in production', async () => {
    await assertMissingRolesPreflight(reader(null), LOCAL, 'production');
  });

  it('treats an empty flag as absent', async () => {
    await assertMissingRolesPreflight(reader(''), LOCAL, 'production');
  });

  it("allows 'on' on a loopback test target", async () => {
    await assertMissingRolesPreflight(reader('on'), LOCAL, 'test');
  });

  it('allows an unset flag on a hosted target', async () => {
    await assertMissingRolesPreflight(reader(null), HOSTED, 'production');
  });

  it('refuses an unparseable target rather than assuming it is local', async () => {
    expect(await rejected(null, 'not-a-url', 'test')).toMatch(/must be a valid URL/);
  });

  it('reads the setting through COALESCE(current_setting(..., true), ""), never bare', async () => {
    const sql: string[] = [];
    await assertMissingRolesPreflight(
      {
        query: (text: string) => {
          sql.push(text);
          return Promise.resolve({ rows: [{ setting: null }] });
        },
      },
      LOCAL,
      'test',
    );
    // A-29-2: the preflight's own read must satisfy the same lint rule it enforces.
    expect(sql[0]).toBe(
      `SELECT COALESCE(current_setting('${MISSING_ROLES_GUC}', true), '') AS setting`,
    );
  });
});

/**
 * MR1-9: the SQL hands the raw value to TypeScript, so the caller must decide with strict equality.
 * Any truthiness test here would let 'ON', 'true' or '1' enable a bypass the SQL never granted.
 */
describe('MR1-9: the TypeScript caller compares strictly against on', () => {
  it("accepts only the exact string 'on'", () => {
    expect(isMissingRolesBypass('on')).toBe(true);
  });

  it('rejects case variants, other truthy strings, and absent values', () => {
    for (const value of [
      'ON',
      'On',
      'oN',
      'true',
      '1',
      'yes',
      'off',
      '',
      ' on',
      'on ',
      null,
      undefined,
    ]) {
      expect(isMissingRolesBypass(value), JSON.stringify(value)).toBe(false);
    }
  });
});
